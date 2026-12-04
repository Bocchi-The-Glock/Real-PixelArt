/* Native JavaScript worker. Input images never leave this browser. */
import { pixelize } from './core/pipeline.js';
import { processColors } from './core/sampling.js';
import { openFrames, decodeImage, decodePng, encodePng } from './core/tools.js';
import { configuration, validateScale } from './core/config.js';
import { anchorSampleIndices, indexFrames, pixelizeSequence } from './core/sequence.js';
import { encodeGif } from './core/gif-encode.js';
import { composeGif } from './core/gif-compose.js';
import { previewGifFrames, selectGifFrames } from './core/gif-selection.js';
import { drawDiagnostics, diagnosticFiles, diagnosticZip, recolorDiagnostics, runtime } from './core/diagnostics.js';

let bootPromise, busy = false;
const progress = (key,id) => self.postMessage({type:'progress',key,id});
async function resource(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('Cannot load local resource '+url+' ('+response.status+')');
  return response.json();
}
function getEngine() {
  return bootPromise ||= (async () => {
    progress('starting');
    const [manifest,libraries] = await Promise.all([resource('./core-manifest.json'),resource('./core/palettes.json')]);
    return {manifest,libraries};
  })().catch(error => { bootPromise=undefined; throw error; });
}
const buffer = bytes => bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength);
self.onmessage = async ({data}) => {
  if (data.type === 'init') {
    try { const {manifest}=await getEngine(); self.postMessage({type:'ready',id:data.id,manifest}); }
    catch(error) { self.postMessage({type:'error',id:data.id,message:String(error.message||error)}); }
    return;
  }
  if (busy) { self.postMessage({type:'error',id:data.id,message:'An operation is already running.'}); return; }
  busy=true;
  try {
    const {libraries}=await getEngine();
    if(data.type==='export') {
      const output=buffer(await encodePng(await decodePng(data.bytes),validateScale(data.scale)));
      self.postMessage({type:'export',id:data.id,output},[output]); return;
    }
    if(data.type==='export-frame') {
      const image=await decodeImage(data.bytes,data.frame);
      const output=buffer(await encodePng(image,validateScale(data.scale??1)));
      self.postMessage({type:'export',id:data.id,output},[output]); return;
    }
    if(data.type==='compose-gif') {
      const composed=await composeGif(data.images,{duration:data.duration??100,scale:data.scale??1},(done,total)=>{
        self.postMessage({type:'progress',key:'frames',id:data.id,done,total});
      });
      const gif=buffer(composed.gif);
      self.postMessage({type:'composed-gif',id:data.id,gif,meta:composed.meta},[gif]); return;
    }
    if(data.type==='gif-previews') {
      const previews=await previewGifFrames(data.bytes,(done,total)=>{
        self.postMessage({type:'progress',key:'preparingGifFrames',id:data.id,done,total});
      });
      const items=previews.items.map(item=>({...item,bytes:buffer(item.bytes)}));
      self.postMessage({type:'gif-previews',id:data.id,items,meta:previews.meta},items.map(item=>item.bytes)); return;
    }
    if(data.type==='select-gif') {
      const selected=await selectGifFrames(data.bytes,{indices:data.indices,duration:data.duration??null},(done,total)=>{
        self.postMessage({type:'progress',key:'frames',id:data.id,done,total});
      });
      const gif=buffer(selected.gif);
      self.postMessage({type:'selected-gif',id:data.id,gif,meta:selected.meta},[gif]); return;
    }
    if(data.type==='recolor') {
      progress('coloring',data.id);
      const colored=processColors(await decodePng(data.bytes),data.settings,libraries);
      const native=buffer(await encodePng(colored.image));
      const debugZip=data.debugZip ? buffer(recolorDiagnostics(data.debugZip,colored)) : null;
      self.postMessage({type:'recolor',id:data.id,native,debugZip,meta:{color_processing:colored.diagnostics,seconds:colored.seconds}},debugZip?[native,debugZip]:[native]); return;
    }
    if(data.type==='animation') {
      const request=data.request||{}, config=configuration(request.config||{});
      const scale=request.scale??1;
      if(![1,2].includes(scale)) throw new Error('animation scale must be 1 or 2');
      const stem=(request.name||'image.gif').replace(/\.[^.]*$/,'').replace(/[\/\\:*?"<>|\x00-\x1f]/g,'').replace(/^[. ]+|[. ]+$/g,'')||'image';
      progress('decoding',data.id);
      // Frame-at-a-time access: the pipeline asks for a bounded sample, then every
      // frame, and each decode is released immediately.
      let decodes=0, decodeTotal=0;
      const opened=await openFrames(data.bytes,()=>{
        decodes++;
        self.postMessage({type:'progress',key:'frames',id:data.id,done:decodes,total:decodeTotal});
      });
      // The pipeline decodes the anchor sample first, then every frame once.
      decodeTotal=opened.frameCount===1?1:opened.frameCount+anchorSampleIndices(opened.frameCount,opened.width*opened.height*opened.frameCount).length;
      try {
        progress('restoring',data.id);
        const result=await pixelizeSequence({frameCount:opened.frameCount,durations:opened.durations,
          loop:opened.loop,width:opened.width,height:opened.height,getFrame:opened.getFrame},config,libraries);
        progress('encoding',data.id);
        const frames=indexFrames(result.frames,result.palette,scale);
        const gif=encodeGif({width:result.frames[0].width*scale,height:result.frames[0].height*scale,
          frames,palette:result.palette,durations:result.durations,loop:result.loop});
        const payload=buffer(gif);
        self.postMessage({type:'animation',id:data.id,gif:payload,meta:{
          kind:'animation',name:stem+'.gif',frames:result.frames.length,
          width:result.frames[0].width*scale,height:result.frames[0].height*scale,scale,
          grid:result.grid,confidence:result.confidence,colors:result.palette.length,
          bytes:gif.length,durations:result.durations,loop:result.loop,
          input:{format:opened.format??null,source_size:[opened.width,opened.height],
            source_durations:opened.sourceDurations??opened.durations,
            source_loop:opened.sourceLoop??opened.loop,
            timing_rounded:(opened.sourceDurations??opened.durations).some((delay,index)=>delay!==result.durations[index])},
          duration_ms:result.durations.reduce((sum,delay)=>sum+delay,0),anchor:result.anchor,
          timings:result.timings,warnings:result.diagnostics.warnings,
          color_processing:{applied:true,output_colors:result.palette.length},
        }},[payload]);
      } finally { opened.close(); }
      return;
    }
    if(data.type!=='process') throw new Error('Unknown operation');
    progress('processing',data.id);
    const start=performance.now(), request=data.request||{}, config=configuration(request.config||{});
    const source=await decodeImage(data.bytes,config.frame), decoded=performance.now();
    const result=pixelize(source,config,libraries);
    const readTime=(decoded-start)/1000;
    result.timings.read_preprocess+=readTime; result.timings.total+=readTime;
    const stem=(request.name||'image.png').replace(/\.[^.]*$/,'').replace(/[\/\\:*?"<>|\x00-\x1f]/g,'').replace(/^[. ]+|[. ]+$/g,'')||'image';
    const reusePreview=Array.isArray(request.preview_size)&&request.preview_size[0]===source.width&&request.preview_size[1]===source.height&&source.metadata.frames===1;
    const native=buffer(await encodePng(result.image));
    const base=result.diagnostics.color_processing.applied ? buffer(await encodePng(result.native_image)) : native.slice(0);
    const output=config.scale===1?native.slice(0):buffer(await encodePng(result.image,config.scale));
    const original=reusePreview?null:buffer(await encodePng(source));
    const diagnosticStart=performance.now();
    const images=request.debug?await drawDiagnostics(result):{};
    result.timings.diagnostics=(performance.now()-diagnosticStart)/1000;
    result.timings.total_with_export=(performance.now()-start)/1000;
    const message={type:'result',id:data.id,output,native,base,original,diagnostics:{},meta:{
      name:stem+'.png',grid:result.grid,confidence:result.confidence,input:source.metadata,reuse_preview:reusePreview,
      timings:result.timings,warnings:result.diagnostics.warnings,config:request.config||{},debug:!!request.debug,
      color_processing:result.diagnostics.color_processing,export_size:[result.image.width*config.scale,result.image.height*config.scale],runtime,
    }};
    const transfers=[output,native,base]; if(original) transfers.push(original);
    if(request.debug) {
      message.debugZip=buffer(diagnosticZip(diagnosticFiles(result,images,config.scale),stem)); transfers.push(message.debugZip);
      for(const [name,png] of Object.entries(images)) { message.diagnostics[name]=buffer(png); transfers.push(message.diagnostics[name]); }
    }
    self.postMessage(message,transfers);
  } catch(error) {
    const message=String(error.message||error);
    // `multi_frame` asks the UI for a frame index instead of failing outright.
    const code=error.code||(/MemoryError|allocation|out of memory|Invalid typed array length|Array buffer allocation/i.test(message)?'memory':'processing');
    self.postMessage({type:'error',id:data.id,message,code,frames:error.frames});
  } finally { busy=false; }
};
