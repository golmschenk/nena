#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import {LambdaFunctionStack} from '../infrastructure/lambda-function-stack';
import {ContainerStack} from "../infrastructure/container-stack";
import {DataHostingStack} from "../infrastructure/data-hosting-stack";
import {SftpServerStack} from "../infrastructure/sftp-server-stack";
import {WorkspaceServerStack} from "../infrastructure/workspace-server-stack";

const app = new cdk.App();

new LambdaFunctionStack(app, 'LambdaFunctionStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
});

new ContainerStack(app, 'ContainerStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
});

const variableStarDatasetDataHostingStack = new DataHostingStack(app, 'VariableStarDatasetDataHostingStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
    dataName: 'variable-star-dataset',
    readerAccountIds: ['776845170306', '376129880223', '924136568137', '257667174570'],
    tags: {'working-group': '6'}
});

const freeFloatingPlanetDataDataHostingStack = new DataHostingStack(app, 'FreeFloatingPlanetDataDataHostingStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
    dataName: 'free-floating-planet-data',
    readerAccountIds: ['776845170306', '376129880223', '924136568137', '257667174570'],
    tags: {'working-group': '11'}
});

new WorkspaceServerStack(app, 'Ag1WorkspaceServerStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
    buckets: [{bucket: freeFloatingPlanetDataDataHostingStack.bucket, access: 'read-write'}],
    users: ['golmschenk', 'wderocco', 'jhulberg', 'poseidon', 'lamchris'],
    rootSshUser: 'golmschenk',
    tags: {'working-group': 'ag1'},
});

const simulatedMicrolensingEventsDatasetDataHostingStack = new DataHostingStack(app, 'SimulatedMicrolensingEventsDatasetDataHostingStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
    dataName: 'simulated-microlensing-events-dataset',
    readerAccountIds: ['776845170306', '376129880223'],
    tags: {'working-group': '7'}
});

const msosLiaisonDataHostingStack = new DataHostingStack(app, 'MsosLiaisonDataHostingStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
    dataName: 'msos-liaison',
    readerAccountIds: ['776845170306', '376129880223', '924136568137', '257667174570'],
    fullAccessAccountIds: ['102797805514', '765894972596'],
    tags: {'working-group': '14'}
});

const gbtdsCommissioningCatalogDataHostingStack = new DataHostingStack(app, 'GbtdsCommissioningCatalogDataHostingStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
    dataName: 'gbtds-commissioning-catalog',
    readerAccountIds: ['776845170306', '376129880223', '924136568137', '257667174570'],
    tags: {'working-group': '15'}
});

new SftpServerStack(app, 'SftpServerStack', {
    env: {account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION},
    userBucketAccessMapping: [
        {
            username: 'golmschenk',
            buckets: [
                variableStarDatasetDataHostingStack.bucket,
                freeFloatingPlanetDataDataHostingStack.bucket,
                simulatedMicrolensingEventsDatasetDataHostingStack.bucket,
                gbtdsCommissioningCatalogDataHostingStack.bucket,
            ]
        },
        {
            username: 'wderocco',
            buckets: [
                freeFloatingPlanetDataDataHostingStack.bucket,
            ]
        },
        {
            username: 'mpenny',
            buckets: [
                simulatedMicrolensingEventsDatasetDataHostingStack.bucket,
            ]
        },
        {
            username: 'alexanderpstephan',
            buckets: [
                variableStarDatasetDataHostingStack.bucket,
            ]
        },
        {
            username: 'skterry',
            buckets: [
                gbtdsCommissioningCatalogDataHostingStack.bucket,
            ]
        },
    ],
    tags: {'working-group': '14'},
});
