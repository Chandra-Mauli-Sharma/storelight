# Helping with Storelight

Reports, ideas and code are all welcome.

- **Something does not work:** [open an issue](https://github.com/Chandra-Mauli-Sharma/storelight/issues/new/choose) with the version, your system, the kind of database and the steps. Never paste a password or real data.
- **An idea:** open an issue that says what you want to get done. How it could look is a bonus.
- **A safety problem:** see [SECURITY.md](SECURITY.md).

## Change the code

[DEVELOPMENT.md](docs/DEVELOPMENT.md) explains how to run, test and package the app, and what each folder holds.

1. For anything larger than a small fix, open an issue first, so that no work is wasted.
2. Keep a change to one thing.
3. Add a test that fails without your change.
4. Run `npm run typecheck` and `npm test`. The tests with real databases also run on GitHub for every pull request.
5. When people will notice the change, describe it in [the guide](docs/GUIDE.md) and in [the list of what is new](CHANGELOG.md).

Words in the app are short, plain and say what happens. A change to data always shows its statement before it runs, and a value is never rounded or guessed.
