import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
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
            if (!/^[a-z_][a-z0-9_-]*$/.test(username) || /[\r\n]/.test(userToPublicSshKeyRecord[username])) {
                throw new Error(`Invalid workspace account configuration for "${username}".`);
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

        // The bucket script reads the current CDK configuration from EC2 metadata.
        const perBootDirectory = '/var/lib/cloud/scripts/per-boot';
        const bucketsScriptPath = `${perBootDirectory}/workspace-00-buckets`;
        userData.addCommands(
            '# Workspace bucket configuration',
            ...buckets.map(({bucket, access}) => `# workspace-bucket ${access} ${bucket.bucketName}`),
            `mkdir -p ${perBootDirectory} || exit 1`,
            `cat > ${bucketsScriptPath} <<'WORKSPACE_BUCKETS' || exit 1`,
            readFileSync(join(__dirname, 'workspace-buckets.sh'), 'utf8').trimEnd(),
            'WORKSPACE_BUCKETS',
            `chmod 0700 ${bucketsScriptPath} || exit 1`,
            bucketsScriptPath,
        );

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
            ssmSessionPermissions: true,
            vpcSubnets: {subnetType: ec2.SubnetType.PUBLIC},
            associatePublicIpAddress: true,
        });

        // Apply the dependency to the EC2 resource because the grant already depends on its role.
        const cfnInstance = instance.node.defaultChild as ec2.CfnInstance;
        for (const {bucket, access} of buckets) {
            const grant = access === 'read-only' ? bucket.grantRead(instance.role) : bucket.grantReadWrite(instance.role);
            grant.applyBefore(cfnInstance);
        }

        new ssm.CfnAssociation(this, 'WorkspaceAccounts', {
            name: 'AWS-RunShellScript',
            targets: [{key: 'InstanceIds', values: [instance.instanceId]}],
            parameters: {
                commands: [[
                    "/bin/bash <<'WORKSPACE_ACCOUNT_SCRIPT'",
                    'set -euo pipefail',
                    "cloud-init status --wait || echo 'cloud-init reported an error; continuing with workspace account provisioning.' >&2",
                    'exec 9>/run/lock/workspace-accounts.lock',
                    'flock -x 9',
                    ...(buckets.length > 0 ? ['groupadd -f workspace-data'] : []),
                    "accounts=$(cat <<'WORKSPACE_ACCOUNT_LIST'",
                    ...users.map(username => `${username} ${userToPublicSshKeyRecord[username]}`),
                    'WORKSPACE_ACCOUNT_LIST',
                    ')',
                    readFileSync(join(__dirname, 'workspace-accounts.sh'), 'utf8').trimEnd(),
                    'WORKSPACE_ACCOUNT_SCRIPT',
                ].join('\n')],
                executionTimeout: ['600'],
            },
            waitForSuccessTimeoutSeconds: 900,
        });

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
