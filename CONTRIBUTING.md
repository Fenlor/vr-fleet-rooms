# Contributing to VR Fleet Rooms

Thanks for helping. Bug reports, test results on other headsets and networks, and code are all
welcome.

## Before you start

- **Bugs and ideas:** open an issue. For bugs, include the headset model and Horizon OS build, how many
  headsets, and what the capture host and server logged.
- **Security problems:** don't open a public issue; follow [SECURITY.md](SECURITY.md).
- **Larger changes:** open an issue first to agree the approach, so your work isn't wasted.

## Contributor licence agreement

Before your first pull request can be merged, you need to agree to the contributor licence agreement
in [CLA.md](CLA.md). It lets the project keep a single copyright holder. That means the project can
also be offered under other licence terms, which helps pay for its development. You keep the copyright
in your contribution.

To agree, add this line to your first pull request's description, using your real name:

> I have read and agree to the VR Fleet Rooms Contributor Licence Agreement (CLA.md), version 1.0.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Make the change, with tests where the code has them:

   | Part | Tests |
   |---|---|
   | Server | `npm test` in `server/` (PostgreSQL) or `npm run test:pglite` |
   | Capture host | `npx vitest run` in `capture/` |
   | Publisher | `go test ./...` in `capture/publisher/` |
   | Agent | `./gradlew :app:testDebugUnitTest` in `agent/` |

3. Match the style of the code around it.
4. Describe what changed and why in the pull request, and how you tested it, especially on real
   headsets.

## Testing on headsets

The capture host runs ADB commands and scrcpy on real headsets. Test on headsets you are allowed to
change, never on someone else's fleet without permission.

## Never commit

- secrets: `.env`, `server/data/`, ADB keys (`adbkey`), tokens or passwords
- details of real deployments: IP addresses, Wi-Fi names, headset serial numbers, organisation names
- downloaded binaries (`tools/`)

## Licence

By contributing, you agree that your contribution is licensed under the
[GNU Affero General Public License v3](LICENSE) and under the terms of [CLA.md](CLA.md).
