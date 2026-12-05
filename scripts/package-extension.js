import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildZipPureNode } from "./zip-builder.js";

const rootDir = process.cwd();
const extDir = path.join(rootDir, "extension");
const assetsDir = path.join(rootDir, "assets");
const zipOut = path.join(assetsDir, "valorant-store-helper.zip");

if (!fs.existsSync(assetsDir)) {
    fs.mkdirSync(assetsDir, { recursive: true });
}

console.log("[PackageExtension] Building valorant-store-helper.zip...");

try {
    // Try system zip command first
    execFileSync("zip", ["-r", zipOut, ".", "-x", "*.DS_Store"], { cwd: extDir, stdio: "pipe" });
    console.log(`[PackageExtension] Success! Generated ${zipOut} using system zip.`);
} catch (e) {
    console.log("[PackageExtension] System zip unavailable, using pure Node.js zip builder fallback...");
    buildZipPureNode(extDir, zipOut);
    console.log(`[PackageExtension] Success! Generated ${zipOut} using pure Node.js.`);
}
