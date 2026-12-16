-- F4-4a (R3-10): the last step of the parcel-registration cutover. Runs inside
-- the barrier AFTER scripts/cutover-registrations.ts --write has exited 0 (every
-- postcondition a–i empty — f is "no open shortfall without a registration").
--   psql -X --set=ON_ERROR_STOP=on --single-transaction -f drizzle/0019_parcel_registrations_validate.sql
-- Fails (and changes nothing) while any open shortfall is still unbound.
ALTER TABLE "receipt_shortfalls" VALIDATE CONSTRAINT "receipt_shortfalls_open_bound";
