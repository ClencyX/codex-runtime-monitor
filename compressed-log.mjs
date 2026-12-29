import fs from 'node:fs';
import {constants,createZstdDecompress,zstdDecompressSync} from 'node:zlib';
import {pipeline} from 'node:stream/promises';

export const compressedLog=file=>file.endsWith('.jsonl.zst');

// Discovery needs only the first session_meta line. Never unpack a whole
// rollout synchronously or persist a second copy of the user's messages.
export function compressedHeader(fd,size){
 for(let limit=32*1024;limit<=1024*1024;limit*=2){
  const input=Buffer.alloc(Math.min(size,limit));
  const n=fs.readSync(fd,input,0,input.length,0);
  // This is deliberately a prefix. Newer Node 24 builds reject it with
  // Z_BUF_ERROR if asked to finish the frame before receiving its tail.
  const prefix=zstdDecompressSync(input.subarray(0,n),{
   finishFlush:constants.ZSTD_e_flush,maxOutputLength:2*1024*1024
  });
  const end=prefix.indexOf(10);
  if(end>=0)return prefix.subarray(0,end);
  if(n>=size)break;
 }
 throw new Error('Missing compressed session header');
}

// Node may finish a truncated zstd stream without reporting an error.
// Check the single rollout frame's block boundaries (RFC 8878 §3.1)
// while streaming. Do not accept a valid prefix as complete coverage.
async function* checkedFrame(chunks){
 let remaining=0,header=Buffer.alloc(0),first=true,last=false,checksum=0;
 for await(const chunk of chunks){
  let pos=0;
  while(pos<chunk.length){
   if(remaining){
    const n=Math.min(remaining,chunk.length-pos);
    remaining-=n;
    pos+=n;
    continue;
   }
   if(last)throw new Error('Unexpected data after compressed log');
   const need=first?5:3;
   const part=chunk.subarray(pos,pos+need-header.length);
   header=Buffer.concat([header,part]);
   pos+=part.length;
   if(header.length<need)continue;
   if(first){
    if(header.readUInt32LE(0)!==0xfd2fb528)throw new Error('Invalid zstd magic');
    const flags=header[4],single=!!(flags&32);
    remaining=(single?0:1)+[0,1,2,4][flags&3]+[single?1:0,2,4,8][flags>>6];
    checksum=flags&4;
    first=false;
   }else{
    const block=header.readUIntLE(0,3);
    last=!!(block&1);
    remaining=((block&6)===2?1:block>>3)+(last?checksum:0);
   }
   header=Buffer.alloc(0);
  }
  yield chunk;
 }
 if(!last||remaining)throw new Error('Truncated compressed log');
}

export async function readCompressed(file,consume){
 const before=await fs.promises.stat(file);
 let size=0;
 await pipeline(fs.createReadStream(file),checkedFrame,createZstdDecompress({chunkSize:131072}),async chunks=>{
  for await(const chunk of chunks){
   size+=chunk.length;
   await consume(chunk);
  }
 });
 const after=await fs.promises.stat(file);
 if(after.mtimeMs!==before.mtimeMs||after.size!==before.size)throw new Error('Compressed log changed');
 return size;
}
