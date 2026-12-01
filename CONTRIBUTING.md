# Contributing to Swarm

Swarm is licensed under MIT. Report reproducible bugs and discuss substantial API or protocol changes in a GitHub issue before opening a pull request.

## Local development

Use Node.js 22.18 or later.

```sh
npm ci
npm run build
npm test
npm run pack:sdk
```

To exercise a browser workload, install the tarball in a separate project and use the [workload tutorial](docs/workload.md).

## Changes and evidence

- Put application-specific computation in the workload's reducer and worker module.
- Preserve ownership checks, timeouts and retry behavior when changing the wire protocol. Include a versioning and compatibility note when a wire change affects existing peers.
- Verify package changes by installing and using the packed SDK in a clean project.
- For distributed performance claims, identify the devices and browsers, network conditions, workload parameters, comparison baseline and rejected or interrupted runs.
- Include the commands you ran and observed results in your pull request. Keep machine-local output, credentials and invite URLs out of patches.

Contributions are made under the project's [MIT license](LICENSE). Record any third-party licenses and redistribution terms with the relevant code or asset.
