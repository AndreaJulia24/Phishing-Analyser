// Reads the number tables saved by Python (numpy .npz = a zip file with one .npy table per name).
const fs = require('fs');
const zlib = require('zlib');

const NUMBER_TYPES = { '<f4': Float32Array, '<f8': Float64Array };

// .npy = a short text about the table, then the numbers one after the other
function readNpy(data) {
    const start = 10 + data.readUInt16LE(8);
    const type = data.toString('latin1', 10, start).match(/'descr': '([^']+)'/)[1];
    return new NUMBER_TYPES[type](new Uint8Array(data.subarray(start)).buffer);
}

function readNpz(file) {
    const zip = fs.readFileSync(file);
    const end = zip.lastIndexOf('PK\x05\x06');               // the table of contents of a zip file is at its end
    const tables = {};
    let entry = zip.readUInt32LE(end + 16);
    for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
        const nameLength = zip.readUInt16LE(entry + 28);
        const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength);
        const header = zip.readUInt32LE(entry + 42);
        const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
        tables[name.replace('.npy', '')] = readNpy(zlib.inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(entry + 20))));
        entry += 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32);
    }
    return tables;
}

module.exports = { readNpz };
