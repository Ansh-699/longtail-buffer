/** What bufferd reports of itself, read on the visitor's behalf: the pages need no address of the service. */
import { local } from "../../../worker/local.ts";
import { serviceGet } from "../../../worker/reads.ts";

export const GET = () => serviceGet(local());
