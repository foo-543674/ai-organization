import { prepareStorage } from "./prepare-storage.js";

if (import.meta.main) (await prepareStorage("check")).db.close();
