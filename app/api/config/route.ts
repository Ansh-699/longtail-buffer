/** What this deployment is: cluster, program, mint and the addresses it uses. Public values only. */
import { local } from "../../../worker/local.ts";
import { configGet } from "../../../worker/reads.ts";

export const GET = () => configGet(local());
