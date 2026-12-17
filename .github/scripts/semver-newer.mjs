// Prints whether version A is newer than version B. Used by npm-release.sh.
//   node semver-newer.mjs <A> <B>
import { isNewerVersion } from "./is-newer-version.mjs";

console.log(isNewerVersion(process.argv[2], process.argv[3]));
