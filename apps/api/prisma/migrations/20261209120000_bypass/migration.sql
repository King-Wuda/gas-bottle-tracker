-- Bypass: a transfer or a return that happened without scanning, recorded after the
-- fact by a manager. The reason it was not scanned and when it physically happened
-- travel together, so the CHECKs refuse one without the other.
ALTER TABLE "Transfer" ADD COLUMN "bypassReason" TEXT,
                       ADD COLUMN "occurredAt" TIMESTAMP(3);
ALTER TABLE "Transfer" ADD CONSTRAINT "Transfer_bypass_complete"
  CHECK (("bypassReason" IS NULL) = ("occurredAt" IS NULL));

ALTER TABLE "ReturnRecord" ADD COLUMN "bypassReason" TEXT,
                           ADD COLUMN "occurredAt" TIMESTAMP(3);
ALTER TABLE "ReturnRecord" ADD CONSTRAINT "ReturnRecord_bypass_complete"
  CHECK (("bypassReason" IS NULL) = ("occurredAt" IS NULL));

-- No driver is there to sign a return recorded after the fact. Every other return
-- still must carry a signature.
ALTER TABLE "ReturnRecord" ALTER COLUMN "signaturePath" DROP NOT NULL;
ALTER TABLE "ReturnRecord" ADD CONSTRAINT "ReturnRecord_signed_unless_bypass"
  CHECK ("signaturePath" IS NOT NULL OR "bypassReason" IS NOT NULL);
