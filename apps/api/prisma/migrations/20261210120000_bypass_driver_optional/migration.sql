-- A bypass may leave the driver out: it is recorded after the fact, and nobody may
-- remember who drove. Every other return still names one.
--
-- Transfer.driverName was already nullable (transfers recorded before driver sign-off
-- have none), so only ReturnRecord changes. No matching CHECK on Transfer: those older
-- rows would fail it, and a NOT VALID one would still refuse any later UPDATE of them.
ALTER TABLE "ReturnRecord" ALTER COLUMN "driverName" DROP NOT NULL;
ALTER TABLE "ReturnRecord" ADD CONSTRAINT "ReturnRecord_driver_unless_bypass"
  CHECK ("driverName" IS NOT NULL OR "bypassReason" IS NOT NULL);
