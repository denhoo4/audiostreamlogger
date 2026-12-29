# Contributing

Everyone can contribute. You need Docker with Compose v2, `bash` and `curl`, on
Linux or a Mac. No Node, ffmpeg or access to any server is needed.

## Set up

1. Fork the repository and clone your fork.
2. Start the development stack:

   ```sh
   scripts/dev.sh up
   ```

3. Open <http://127.0.0.1:9713>. The admin screen is at `/settings`, with user `admin`
   and password `developer`.

The stack records two test streams. It has its own database and recordings in `.dev/`
and does not touch a real install on the same machine.

| Command | What it does |
| --- | --- |
| `scripts/dev.sh up` | Build and start. Run it again after a code change. |
| `scripts/dev.sh logs recorder` | Follow the logs of one service, or of all without a name. |
| `scripts/dev.sh test` | Run all tests. Add `api`, `worker`, `recorder` or `frontend` for one. |
| `scripts/dev.sh down` | Stop, keep the data. |
| `scripts/dev.sh reset` | Stop and delete the data of this stack. |

Working on two branches at once? Give the second checkout its own name and port:
`DEV_PROJECT=asl-dev2 DEV_PORT=9714 scripts/dev.sh up`.

## Send a change

1. Make a branch for one change, and add or update tests.
2. Update the docs that your change makes out of date.
3. Run `scripts/dev.sh test`.
4. Open a pull request against `main`. Say what changes for the user and how you
   tested it.

GitHub runs all tests and starts the whole stack once. All checks must be green before
a merge, and the maintainer decides what is merged. If it is your first pull request,
the maintainer may have to start the checks for you.

Two things to keep in mind:

- **A running recording is the most important thing.** Restarting the recorder cuts the
  current hour, so mention it when your change needs that.
- **People upgrade with an existing database.** Schema changes must work on it without
  losing data. See `src/api/db/schema.js` for the pattern.

Never commit passwords, tokens, recordings or a `.env` file.

## License

The project is licensed under [AGPL-3.0](LICENSE). By contributing you agree that your
contribution is licensed under the same terms.
