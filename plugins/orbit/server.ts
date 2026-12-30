import { defineFacet } from "@earendil-works/pi-roam/v1";
import { serveAgents } from "./provider/server.ts";

export default defineFacet((host, facet) => serveAgents(host, facet));
