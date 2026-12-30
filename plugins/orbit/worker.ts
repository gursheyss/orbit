import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveAgentsHere } from "./provider/worker.ts";

export default defineFacet((host, self) => {
	serveAgentsHere(host, self);
});
