# 3. The database refuses overlapping firings

Status: accepted on 2026-01-29

Two firings in one kiln can never overlap, because an exclusion constraint in PostgreSQL refuses the second one.

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE firings ADD CONSTRAINT one_firing_per_kiln
  EXCLUDE USING gist (kiln_id WITH =, during WITH &&)
  WHERE (status <> 'cancelled');
```

The first version asked "is the kiln free?" and then inserted. On 27 January two people at Old Dairy pressed the button
within the same second, and the kiln was planned twice.

`during` runs until the kiln has cooled to 80 °C, not until the heating stops. A kiln that is still hot is not free.

The code catches error `23P01` and says which firing is in the way. Do not add a check before the insert: it is wrong as
soon as two people are quick.
