# Welcome to your CDK TypeScript project

This is a blank project for CDK development with TypeScript.

The `cdk.json` file tells the CDK Toolkit how to execute your app.

## Useful commands

* `npm run build`   compile typescript to js
* `npm run watch`   watch for changes and compile
* `npm run test`    perform the jest unit tests
* `npx cdk deploy`  deploy this stack to your default AWS account/region
* `npx cdk diff`    compare deployed stack with current state
* `npx cdk synth`   emits the synthesized CloudFormation template

## Container components

Supply the component configuration at synthesis or deployment time.

```shell
npx cdk synth ContainerStack -c nenaConfiguration=/path/to/nena_configuration.toml
```

In TypeScript, use `new ContainerStack(app, 'ContainerStack', {configurationPath})`.
To host multiple components on its VPC and ECS cluster, call `stack.addComponent(anotherPath)`.
The CLI also accepts the complete list of paths as a JSON array under
`context.nenaConfiguration` in `cdk.json`. Relative paths resolve from the CDK app's
working directory. Omitting the context builds only the other stacks. When updating an
existing ContainerStack, supply its full component list. Removing a component removes its
queue and service. Drain any pending work before migrating the old example stack.

```toml
component_pipeline_name = "light_curve_model"
container_image_uri = "docker.io/mygroup/light_curve_model:1.0.0"
input_event_source_names = ["photometry"]
upper_bound_run_time__seconds = 300
target_backlog_per_worker = 2
required_s3_buckets = [
    { name = "my-light-curves", container_path = "/workspace/input_data" },
    { name = "my-model-results", prefix = "fits", container_path = "/workspace/output_data", read_only = false },
]
```

Use an existing bucket name or a table for each mount. A bare name mounts the whole
bucket read-only at `/workspace/<bucket-name>`. A prefix selects a directory within the
bucket. Specify `[]` for a component that only uses events. Use the same container
paths for local Compose volumes. The component's EC2 hosts mount the datasets with
their instance role. Cross-account buckets must also allow that role access.

Use a Linux x86-64 component image built with the corrected `nena_component_tools`
0.4.2 or later. The component's normal entrypoint runs in ECS. Each subscription
selects `task.completed` events from the named upstream sources on the default
EventBridge bus. The CSV example in `src/` reads `input_data/example0.csv`, writes its
sum to `output_data/example0.txt`, and emits the output filename. To use it, build the
image from `src/` (an unpublished 0.4.2 wheel can be placed in the build context),
configure its registry URI and the two data mounts as above, and
upload a CSV of integers to the input bucket. After deployment, submit its example event with `aws events put-events --entries file://scripts/example_input_event.json`.
SQS may redeliver an input, so component output writes should tolerate retries.

ECS scales each service using its visible SQS messages per running worker. The optional
`target_backlog_per_worker` defaults to 2. To tune it, divide the acceptable queue wait
by the average processing time. A waiting message can start the service from zero.
The stack enables ECS task protection in the worker environment. The framework acquires
protection before handing a job to component code
and releases it before polling again. Idle workers can scale in while a long job runs.

For an existing deployment, build each component with `nena_component_tools>=0.4.2`
and point its TOML at the new image tag or digest in the stack update. The service
depends on its task-role permissions, and CloudFormation creates the new scaling policy
after the service update. Use a distinct image reference to trigger the task-definition rollout.
