// Git hooks export the repository they run in (GIT_DIR and friends). Tests create their own repositories, so an
// inherited value would make their git commands act on this checkout instead.
import { GIT_REPOSITORY_VARIABLES } from "../src/update/exec-port.js";

for (const name of GIT_REPOSITORY_VARIABLES) delete process.env[name];
