"use strict";

/*
 * Splits a file holding several flight logs into one file per log.
 *
 * NW.js picks the folder with its native dialog and writes with Node's fs. A
 * browser tab uses the File System Access API where available, or downloads each
 * file otherwise (Firefox, Safari), where no folder can be chosen.
 */

/**
 * One {name, data} per flight log, numbered as in the log selector. The data is
 * the log's own bytes, untouched, so anything before the first log is dropped.
 */
function splitLogFile(filename, data) {
    const index = new FlightLogIndex(data);
    const count = index.getLogCount();
    // A shared log is named by its server, so keep the name from leaving the folder
    const safeName = filename.replace(/[\\/]/g, "_");
    const extensionStart = safeName.lastIndexOf(".");
    const base = extensionStart > 0 ? safeName.slice(0, extensionStart) : safeName;
    const extension = extensionStart > 0 ? safeName.slice(extensionStart) : ".bbl";
    const digits = Math.max(2, String(count).length);
    const parts = [];

    for (let i = 0; i < count; i++) {
        parts.push({
            name: `${base}_${String(i + 1).padStart(digits, "0")}${extension}`,
            data: data.subarray(index.getLogBeginOffset(i), index.getLogBeginOffset(i + 1)),
        });
    }

    return parts;
}

/**
 * Ask which folder to save into, starting in the folder of the source file when
 * its location is known: sourceFile.path under NW.js, sourceHandle (a
 * FileSystemFileHandle) in a browser. Cancelling resolves to null. Browsers only
 * open the picker shortly after a user gesture, so call this from the click
 * handler before doing any slow work.
 */
function pickSplitFolder(sourceFile, sourceHandle) {
    if (typeof require === "function") {
        return pickNativeSplitFolder(sourceFile);
    }
    return pickBrowserSplitFolder(sourceHandle);
}

function pickNativeSplitFolder(sourceFile) {
    return new Promise(function(resolve, reject) {
        const fs = require("fs");
        const path = require("path");
        const input = document.createElement("input");
        input.type = "file";
        input.style.display = "none";
        input.setAttribute("nwdirectory", "");
        if (sourceFile.path) {
            input.setAttribute("nwworkingdir", path.dirname(sourceFile.path));
        }

        function cleanup() {
            input.remove();
        }

        input.addEventListener("cancel", function() {
            cleanup();
            resolve(null);
        }, {once: true});
        input.addEventListener("change", function() {
            const folder = input.value;
            cleanup();
            if (!folder) {
                resolve(null);
                return;
            }
            resolve({
                name: folder,
                exists: async function(filename) {
                    return fs.existsSync(path.join(folder, filename));
                },
                write: async function(filename, data) {
                    await fs.promises.writeFile(path.join(folder, filename), data);
                },
            });
        }, {once: true});

        document.body.appendChild(input);
        try {
            input.click();
        } catch (error) {
            cleanup();
            reject(error);
        }
    });
}

async function pickBrowserSplitFolder(sourceHandle) {
    if (typeof window.showDirectoryPicker !== "function") {
        return downloadTarget();
    }

    const options = {mode: "readwrite"};
    // A file handle makes the picker open in the folder containing that file
    const startIn = await sourceHandle;
    if (startIn) {
        options.startIn = startIn;
    }

    let directory;
    try {
        directory = await window.showDirectoryPicker(options);
    } catch (error) {
        // The user dismissing the picker isn't an error worth reporting
        if (error && error.name === "AbortError") {
            return null;
        }
        throw error;
    }

    return {
        name: directory.name,
        exists: async function(filename) {
            try {
                await directory.getFileHandle(filename);
                return true;
            } catch (error) {
                if (error.name === "NotFoundError") {
                    return false;
                }
                throw error;
            }
        },
        write: async function(filename, data) {
            const fileHandle = await directory.getFileHandle(filename, {create: true});
            const writable = await fileHandle.createWritable();
            await writable.write(data);
            await writable.close();
        },
    };
}

function downloadTarget() {
    return {
        name: null,
        exists: async function() {
            return false;
        },
        write: async function(filename, data) {
            const anchor = document.createElement("a");
            anchor.download = filename;
            anchor.href = window.URL.createObjectURL(new Blob([data]));
            anchor.click();
            // Give the browser time to start the download before releasing the blob
            setTimeout(function() {
                window.URL.revokeObjectURL(anchor.href);
            }, 10000);
        },
    };
}

/**
 * Write the parts into the target folder, asking first if that would replace
 * files. Resolves to false if the user declines.
 */
async function writeSplitLogs(parts, target) {
    const existing = [];
    for (const part of parts) {
        if (await target.exists(part.name)) {
            existing.push(part.name);
        }
    }

    if (existing.length && !confirm(`Replace these existing files?\n\n${existing.join("\n")}`)) {
        return false;
    }

    for (const part of parts) {
        await target.write(part.name, part.data);
    }

    return true;
}
