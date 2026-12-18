'use strict';
const {writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {buildBrandPngBuffer}=require('../trayIcon.cjs');
const sizes=[16,20,24,32,40,48,64,128,256];
const icons=sizes.map(size=>buildBrandPngBuffer(size));
const table=Buffer.alloc(6+16*icons.length);
table.writeUInt16LE(1,2);
table.writeUInt16LE(icons.length,4);
let offset=table.length;
for (const [index,icon] of icons.entries()) {
  const start=6+16*index;
  table[start]=table[start+1]=sizes[index] % 256;
  table.writeUInt16LE(1,start+4);
  table.writeUInt16LE(32,start+6);
  table.writeUInt32LE(icon.length,start+8);
  table.writeUInt32LE(offset,start+12);
  offset+=icon.length;
}
writeFileSync(join(__dirname,'OurFuture.ico'), Buffer.concat([table,...icons]));
