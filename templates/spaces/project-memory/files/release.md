# Put a version live

We release on Tuesday or Wednesday before noon. Never on a Friday: most firings run over the weekend, and members look at
the page then.

1. `npm test` and `npm run build` on `main`.
2. Read the new files in `migrations/`. An index on `bookings` or `firings` needs
   [its own file](traps/index-in-a-migration.md).
3. `npm run release`. It makes a backup, runs the migrations, starts the new web process, waits for `/health`, and stops
   the old one. The worker restarts last.
4. Open the kiln page of Old Dairy. The time when the kiln can be opened must be the same as before.
5. `npm run jobs:oldest` prints the age of the oldest waiting job. It should be under ten seconds.

To go back: `npm run release -- --version <the one before>`. Migrations stay, so every migration must also work with the
version before it. That is why a column is dropped one release after the code stopped using it.
