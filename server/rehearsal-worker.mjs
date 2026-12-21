import { parentPort, workerData } from "node:worker_threads";
import { copyForRehearsal } from "./migration.mjs";

const { dir, plan, proofs } = workerData;
parentPort.postMessage(copyForRehearsal(dir, plan, proofs));
