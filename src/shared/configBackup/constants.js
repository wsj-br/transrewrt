/** Minimum length for a backup passphrase. The archive still contains secrets, so short phrases are refused. */
const MIN_PASSPHRASE_LENGTH = 12;

/** Encrypted backup filename extension (the inner payload is still a ZIP). */
const ENCRYPTED_BACKUP_EXTENSION = "trbk";

const ZIP_BACKUP_EXTENSION = "zip";

module.exports = {
  MIN_PASSPHRASE_LENGTH,
  ENCRYPTED_BACKUP_EXTENSION,
  ZIP_BACKUP_EXTENSION,
};
