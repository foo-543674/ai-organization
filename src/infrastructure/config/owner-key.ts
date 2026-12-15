import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

export const privateDirectory = (path: string): void => {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.geteuid?.())
    throw new Error("Unsafe database directory");
  chmodSync(path, 0o700);
};

/** Reads a key file that already exists; it must be a private regular file of this process. */
const readExistingKey = (path: string): string => {
  const existing = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(existing);
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0)
      throw new Error("Unsafe owner key file");
    const key = readFileSync(existing, "utf8").trim();
    if (!/^[!-~]+$/.test(key)) throw new Error("Invalid owner key");
    return key;
  } finally {
    closeSync(existing);
  }
};

const alreadyExists = (error: unknown): boolean =>
  error instanceof Error && "code" in error && error.code === "EEXIST";

export const ownerKey = (path: string): string => {
  let fd: number | undefined;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if (!alreadyExists(error)) throw error;
  }
  if (fd === undefined) return readExistingKey(path);
  try {
    const key = randomBytes(32).toString("base64url");
    fchmodSync(fd, 0o600);
    writeFileSync(fd, key);
    return key;
  } finally {
    closeSync(fd);
  }
};
