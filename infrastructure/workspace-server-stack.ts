import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import {Construct} from 'constructs';
import {NenaBaseStack, NenaBaseStackProps} from './nena-base-stack';
import {userToPublicSshKeyRecord} from './ssh-users';

interface WorkspaceServerStackProps extends NenaBaseStackProps {
    buckets: readonly {bucket: s3.IBucket; access: 'read-only' | 'read-write'}[];
    users: readonly string[];
    rootSshUser?: string;
}

export class WorkspaceServerStack extends NenaBaseStack {
    constructor(scope: Construct, id: string, props: WorkspaceServerStackProps) {
        super(scope, id, props);

        const users = [...new Set(props.users)];
        for (const username of users) {
            if (!Object.hasOwn(userToPublicSshKeyRecord, username)) {
                throw new Error(`No public SSH key is configured for workspace user "${username}".`);
            }
        }

        const {rootSshUser} = props;
        if (rootSshUser !== undefined && !users.includes(rootSshUser)) {
            throw new Error('The workspace root SSH user must be in the workspace users list.');
        }

        const {buckets} = props;
        const bucketNames = new Set(buckets.map(({bucket}) => bucket.bucketName));
        if (bucketNames.size !== buckets.length) {
            throw new Error('Each workspace bucket can only be mounted once.');
        }

        const vpc = new ec2.Vpc(this, 'WorkspaceServerVpc', {
            maxAzs: 1,
            natGateways: 0,
            subnetConfiguration: [
                {
                    name: 'public',
                    subnetType: ec2.SubnetType.PUBLIC,
                },
            ],
        });

        const securityGroup = new ec2.SecurityGroup(this, 'WorkspaceServerSecurityGroup', {
            vpc,
            allowAllOutbound: true,
        });

        securityGroup.addIngressRule(
            ec2.Peer.anyIpv4(),
            ec2.Port.tcp(22),
            'Allow SSH inbound',
        );

        const userData = ec2.UserData.forLinux();

        if (rootSshUser !== undefined) {
            userData.addCommands(
                `mkdir -p /root/.ssh`,
                `echo '${userToPublicSshKeyRecord[rootSshUser]}' > /root/.ssh/authorized_keys`,
                `chmod 700 /root/.ssh`,
                `chmod 600 /root/.ssh/authorized_keys`,
            );
        }

        userData.addCommands(
            `sed -i '/^#\\?PermitRootLogin/d' /etc/ssh/sshd_config`,
            `echo 'PermitRootLogin ${rootSshUser === undefined ? 'no' : 'without-password'}' >> /etc/ssh/sshd_config`,
            `sed -i '/^#\\?PasswordAuthentication/d' /etc/ssh/sshd_config`,
            `echo 'PasswordAuthentication no' >> /etc/ssh/sshd_config`,
            `sed -i '/^#\\?KbdInteractiveAuthentication/d' /etc/ssh/sshd_config`,
            `echo 'KbdInteractiveAuthentication no' >> /etc/ssh/sshd_config`,
            `systemctl restart sshd`,
        );

        const hasBuckets = buckets.length > 0;
        const dataGroup = 'workspace-data';
        if (hasBuckets) {
            userData.addCommands(`groupadd -f ${dataGroup} || exit 1`);
        }

        // Cloud-init caches its first-boot script. The per-boot hook reads the current CDK user list from EC2 metadata.
        const accountsScript = readFileSync(join(__dirname, 'workspace-accounts.sh'), 'utf8').trimEnd();
        const accountsScriptDir = '/var/lib/cloud/scripts/per-boot';
        const accountsScriptPath = `${accountsScriptDir}/workspace-accounts`;
        userData.addCommands(
            '# Workspace account configuration',
            ...users.map(username => `# workspace-user ${username} ${userToPublicSshKeyRecord[username]}`),
            `mkdir -p ${accountsScriptDir} || exit 1`,
            `cat > ${accountsScriptPath} <<'WORKSPACE_ACCOUNTS' || exit 1`,
            accountsScript,
            'WORKSPACE_ACCOUNTS',
            `chmod 0700 ${accountsScriptPath} && ${accountsScriptPath} || exit 1`,
        );

        if (hasBuckets) {
            userData.addCommands(
                'dnf install -y mount-s3 || exit 1',
                `workspace_data_gid=$(getent group ${dataGroup} | cut -d: -f3)`,
            );

            for (const {bucket, access} of buckets) {
                const mountPath = `/data/${bucket.bucketName}`;
                const accessOptions = access === 'read-only'
                    ? 'ro,file-mode=0440,dir-mode=0550'
                    : 'rw,file-mode=0660,dir-mode=0770,allow-overwrite,allow-delete';
                const mountOptions = `_netdev,nosuid,nodev,nofail,allow-other,gid=$workspace_data_gid,${accessOptions}`;
                userData.addCommands(
                    `mkdir -p '${mountPath}' || exit 1`,
                    `fstab_entry="s3://${bucket.bucketName}/ ${mountPath} mount-s3 ${mountOptions} 0 0"`,
                    `grep -Fqx -- "$fstab_entry" /etc/fstab || printf '%s\\n' "$fstab_entry" >> /etc/fstab || exit 1`,
                );
            }

            userData.addCommands('systemctl daemon-reload', 'mount -a -t mount-s3');
        }

        const instance = new ec2.Instance(this, 'WorkspaceServerInstance', {
            vpc,
            instanceType: ec2.InstanceType.of(ec2.InstanceClass.M8G, ec2.InstanceSize.XLARGE8),
            machineImage: ec2.MachineImage.genericLinux({
                'us-east-1': 'ami-0133172b31f306a2a', // Amazon Linux 2023.12.20261204, kernel 6.1, ARM64
            }),
            blockDevices: [{
                deviceName: '/dev/xvda',
                volume: ec2.BlockDeviceVolume.ebs(1024, {
                    volumeType: ec2.EbsDeviceVolumeType.GP3,
                    deleteOnTermination: true,
                }),
            }],
            securityGroup,
            userData,
            userDataCausesReplacement: false,
            vpcSubnets: {subnetType: ec2.SubnetType.PUBLIC},
            associatePublicIpAddress: true,
        });

        // Apply the dependency to the EC2 resource because the grant already depends on its role.
        const cfnInstance = instance.node.defaultChild as ec2.CfnInstance;
        for (const {bucket, access} of buckets) {
            const grant = access === 'read-only' ? bucket.grantRead(instance.role) : bucket.grantReadWrite(instance.role);
            grant.applyBefore(cfnInstance);
        }

        const elasticIp = new ec2.CfnEIP(this, 'WorkspaceServerElasticIp', {domain: 'vpc'});
        elasticIp.node.addDependency(vpc.selectSubnets({subnetType: ec2.SubnetType.PUBLIC}).internetConnectivityEstablished);
        elasticIp.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

        new ec2.CfnEIPAssociation(this, 'WorkspaceServerElasticIpAssociation', {
            allocationId: elasticIp.attrAllocationId,
            instanceId: instance.instanceId,
        });

        new cdk.CfnOutput(this, 'WorkspaceServerPublicIp', {value: elasticIp.attrPublicIp});
    }
}
