import {createHash} from 'node:crypto';
import * as cdk from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import {CfnScalingPolicy} from 'aws-cdk-lib/aws-applicationautoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import {Construct} from 'constructs';
import {BucketMount, readComponentConfiguration} from './component-configuration';

export interface ContainerStackProps extends cdk.StackProps {
    readonly configurationPath: string;
}

function componentImage(scope: Construct, uri: string): ecs.ContainerImage {
    const privateEcr = /^(\d{12})\.dkr\.ecr\.([\w-]+)\.amazonaws\.com(?:\.cn)?\/([^:@]+)(?:[:@](.+))?$/.exec(uri);
    if (!privateEcr) {
        return ecs.ContainerImage.fromRegistry(uri);
    }
    const [, account, region, repository, tagOrDigest] = privateEcr;
    const arn = cdk.Stack.of(scope).formatArn({
        service: 'ecr', account, region, resource: 'repository', resourceName: repository,
    });
    return ecs.ContainerImage.fromEcrRepository(ecr.Repository.fromRepositoryAttributes(scope, 'ImageRepository', {
        repositoryName: repository, repositoryArn: arn,
    }), tagOrDigest);
}

function mountBuckets(scope: Construct, mounts: BucketMount[], hosts: autoscaling.AutoScalingGroup,
                      task: ecs.Ec2TaskDefinition, container: ecs.ContainerDefinition) {
    if (mounts.length === 0) {
        return;
    }

    const access = new iam.Policy(scope, 'MountedBucketAccess');
    access.attachToRole(hosts.role);
    hosts.node.defaultChild!.node.addDependency(access);

    const fstab: string[] = [];
    const paths: string[] = [];
    for (const [index, mount] of mounts.entries()) {
        const bucket = s3.Bucket.fromBucketName(scope, `Bucket${index}`, mount.name);
        const hostPath = `/mnt/nena/data${index}`;
        paths.push(hostPath);
        const permissions = mount.readOnly ? 'ro,dir-mode=0555,file-mode=0444' : 'rw,dir-mode=0777,file-mode=0666,allow-overwrite';
        fstab.push(`s3://${mount.name}/${mount.prefix} ${hostPath} mount-s3 _netdev,nosuid,nodev,nofail,allow-other,${permissions} 0 0`);
        access.addStatements(new iam.PolicyStatement({
            actions: ['s3:ListBucket'], resources: [bucket.bucketArn],
            conditions: mount.prefix ? {StringLike: {'s3:prefix': mount.prefix + '*'}} : undefined,
        }));
        access.addStatements(new iam.PolicyStatement({
            actions: mount.readOnly ? ['s3:GetObject'] : ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload'],
            resources: [bucket.arnForObjects(mount.prefix + '*')],
        }));

        const volume = `data${index}`;
        task.addVolume({name: volume, host: {sourcePath: hostPath}});
        container.addMountPoints({sourceVolume: volume, containerPath: mount.containerPath, readOnly: mount.readOnly});
    }

    // During a rolling host update, an older instance may have other buckets at these paths.
    // ECS creates missing bind-mount directories, so verify the mount layout before placement.
    const layout = createHash('sha256').update(JSON.stringify(fstab)).digest('hex');
    task.addPlacementConstraint(ecs.PlacementConstraint.memberOf(`attribute:nena.mounts == ${layout}`));

    // ECS starts after cloud-final on the optimized AMI. Keep the same mount gate on reboot.
    hosts.addUserData(
        'set -e',
        'mkdir -p /etc/systemd/system/ecs.service.d',
        "cat > /etc/systemd/system/ecs.service.d/data-mounts.conf <<'UNIT'",
        '[Unit]', `RequiresMountsFor=${paths.join(' ')}`, '[Service]',
        ...paths.map(path => `ExecStartPre=/usr/bin/mountpoint -q ${path}`), 'UNIT',
        `mkdir -p ${paths.join(' ')}`,
        "cat >> /etc/fstab <<'FSTAB'", ...fstab, 'FSTAB',
        `echo 'ECS_INSTANCE_ATTRIBUTES={"nena.mounts":"${layout}"}' >> /etc/ecs/ecs.config`,
        'systemctl daemon-reload',
        'dnf install -y mount-s3',
        ...paths.map(path => `mountpoint -q ${path} || mount ${path}`),
    );
}

export class ContainerStack extends cdk.Stack {
    private readonly cluster: ecs.Cluster;

    constructor(scope: Construct, id: string, props: ContainerStackProps) {
        super(scope, id, props);
        const vpc = new ec2.Vpc(this, 'Vpc', {maxAzs: 2, natGateways: 1});
        this.cluster = new ecs.Cluster(this, 'EcsClusterContainerStepFunctionExample', {
            vpc, containerInsightsV2: ecs.ContainerInsights.ENABLED,
        });
        this.addComponent(props.configurationPath);
    }

    public addComponent(configurationPath: string): void {
        const config = readComponentConfiguration(configurationPath);
        const component = new Construct(this, `Component-${config.name}`);
        // Hosts run Mountpoint with an instance role dedicated to this component's datasets.
        const maxHosts = 10;
        const hosts = new autoscaling.AutoScalingGroup(component, 'Hosts', {
            vpc: this.cluster.vpc,
            instanceType: new ec2.InstanceType('t3.small'),
            machineImage: ecs.EcsOptimizedImage.amazonLinux2023(),
            requireImdsv2: true,
            minCapacity: 0, maxCapacity: maxHosts,
            updatePolicy: autoscaling.UpdatePolicy.rollingUpdate({minInstancesInService: 0}),
        });
        const provider = new ecs.AsgCapacityProvider(component, 'CapacityProvider', {autoScalingGroup: hosts});
        this.cluster.addAsgCapacityProvider(provider);

        const dlq = new sqs.Queue(component, 'JobsDlq', {retentionPeriod: cdk.Duration.days(14)});
        const jobs = new sqs.Queue(component, 'JobsQueue', {
            visibilityTimeout: cdk.Duration.seconds(Math.min(43200, Math.max(60, 2 * config.runtime))),
            deadLetterQueue: {queue: dlq, maxReceiveCount: 5},
        });
        const task = new ecs.Ec2TaskDefinition(component, 'Task');
        jobs.grantConsumeMessages(task.taskRole);
        task.addToTaskRolePolicy(new iam.PolicyStatement({
            actions: ['ecs:GetTaskProtection', 'ecs:UpdateTaskProtection'],
            resources: [this.cluster.arnForTasks('*')],
        }));
        const bus = events.EventBus.fromEventBusName(component, 'EventBus', 'default');
        bus.grantPutEventsTo(task.taskRole);
        const container = task.addContainer('Worker', {
            image: componentImage(component, config.image),
            memoryLimitMiB: 512,
            logging: ecs.LogDrivers.awsLogs({streamPrefix: 'worker'}),
            environment: {
                NENA_DEPLOYMENT_TYPE: 'production',
                NENA_ECS_TASK_PROTECTION: 'true',
                NENA_SQS_QUEUE_URL: jobs.queueUrl,
                NENA_COMPONENT_PIPELINE_NAME: config.name,
                NENA_UPPER_BOUND_RUN_TIME__SECONDS: String(config.runtime),
            },
        });
        mountBuckets(component, config.mounts, hosts, task, container);

        const service = new ecs.Ec2Service(component, 'WorkerService', {
            cluster: this.cluster, taskDefinition: task, desiredCount: 0,
            capacityProviderStrategies: [{capacityProvider: provider.capacityProviderName, weight: 1}],
            enableECSManagedTags: true,
        });
        service.node.addDependency(this.cluster);
        // A 2 GiB t3.small fits three 512 MiB workers with room for the OS and ECS agent.
        const maxWorkers = 3 * maxHosts;
        const scaling = service.autoScaleTaskCount({minCapacity: 0, maxCapacity: maxWorkers});
        const wakeUpValue = config.targetBacklogPerWorker + 1;
        // Use the CloudFormation construct because CDK's target-tracking helper only accepts direct metrics.
        const policy = new CfnScalingPolicy(component, 'BacklogPerWorker', {
            policyName: cdk.Names.uniqueId(component) + 'BacklogPerWorker',
            policyType: 'TargetTrackingScaling',
            scalingTargetId: scaling.scalableTargetRef.resourceId,
            targetTrackingScalingPolicyConfiguration: {
                targetValue: config.targetBacklogPerWorker,
                customizedMetricSpecification: {
                    metrics: [
                        {
                            id: 'visible', returnData: false,
                            metricStat: {
                                stat: 'Sum',
                                metric: {
                                    namespace: 'AWS/SQS', metricName: 'ApproximateNumberOfMessagesVisible',
                                    dimensions: [{name: 'QueueName', value: jobs.queueName}],
                                },
                            },
                        },
                        {
                            id: 'running', returnData: false,
                            metricStat: {
                                stat: 'Average',
                                metric: {
                                    namespace: 'ECS/ContainerInsights', metricName: 'RunningTaskCount',
                                    dimensions: [
                                        {name: 'ClusterName', value: this.cluster.clusterName},
                                        {name: 'ServiceName', value: service.serviceName},
                                    ],
                                },
                            },
                        },
                        {
                            id: 'backlog', returnData: true,
                            // An empty queue reports zero. A waiting message can wake a service
                            // even before Container Insights has reported its first worker.
                            expression: `IF(visible, IF(FILL(running, 0), visible / running, ${wakeUpValue}), 0)`,
                        },
                    ],
                },
            },
        });
        policy.node.addDependency(service);

        new events.Rule(component, 'Subscription', {
            eventBus: bus,
            eventPattern: {source: config.sources, detailType: ['task.completed']},
            targets: [new targets.SqsQueue(jobs, {message: events.RuleTargetInput.fromEventPath('$.detail')})],
        });
    }
}
