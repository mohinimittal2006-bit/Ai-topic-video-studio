let plan = null;
const $ = id => document.getElementById(id);
const status = message => $("status").textContent = message;
let recorder = null, recordedChunks = [], recordedBlob = null;
async function post(url, body) {
  const r=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const data=await r.json(); if(!r.ok)throw new Error(data.error||"Something went wrong."); return data;
}
$("scriptBtn").addEventListener("click",async()=>{
  const topic=$("topic").value.trim(); if(topic.length<3)return status("Please enter a topic with at least 3 characters.");
  $("scriptBtn").disabled=true;status("Writing your 90-second video plan...");
  try{
    plan=await post("/api/generate-script",{topic,language:$("language").value,style:$("style").value});
    $("videoTitle").textContent=plan.title||"Your scenes";$("description").textContent=plan.description||"";
    $("scenes").innerHTML="";
    plan.scenes.forEach((s,i)=>{
      const div=document.createElement("div");div.className="scene";
      const n=document.createElement("strong");n.textContent=`SCENE ${i+1}`;
      const p=document.createElement("p");p.textContent=s.narration||"";
      const small=document.createElement("small");small.textContent=`Visual: ${s.visual_query||"General footage"} • Caption: ${s.caption||""}`;
      div.append(n,p,small);$("scenes").append(div);
    });
    $("editor").classList.remove("hidden");$("result").classList.add("hidden");
    status("Plan ready. You can record narration or upload audio and music before rendering.");
    $("editor").scrollIntoView({behavior:"smooth"});
  }catch(e){status(e.message);}finally{$("scriptBtn").disabled=false;}
});
$("recordBtn").addEventListener("click",async()=>{
  try{
    if(recorder&&recorder.state==="recording"){recorder.stop();$("recordBtn").textContent="Record narration";return;}
    const stream=await navigator.mediaDevices.getUserMedia({audio:true});
    recordedChunks=[];recorder=new MediaRecorder(stream);
    recorder.ondataavailable=e=>{if(e.data.size)recordedChunks.push(e.data);};
    recorder.onstop=()=>{recordedBlob=new Blob(recordedChunks,{type:recorder.mimeType||"audio/webm"});$("recordStatus").textContent="Voice recording ready.";stream.getTracks().forEach(t=>t.stop());};
    recorder.start();$("recordBtn").textContent="Stop recording";$("recordStatus").textContent="Recording… read your script aloud. Tap Stop when finished.";
  }catch(e){status("Microphone access was unavailable. You can upload a voice recording instead.");}
});
$("renderBtn").addEventListener("click",async()=>{
  if(!plan)return;
  $("renderBtn").disabled=true;status("Finding footage, adding captions and rendering your video. This can take a few minutes.");
  try{
    const form=new FormData();form.append("plan",JSON.stringify(plan));
    const narrationFile=$("narrationFile").files[0];
    const musicFile=$("musicFile").files[0];
    if(recordedBlob)form.append("narration",recordedBlob,"voiceover.webm");
    else if(narrationFile)form.append("narration",narrationFile);
    if(musicFile)form.append("music",musicFile);
    const response=await fetch("/api/render",{method:"POST",body:form});
    const result=await response.json();if(!response.ok)throw new Error(result.error||"Video rendering failed.");
    $("video").src=result.url;$("download").href=result.url;$("resultTitle").textContent=result.title;$("resultNote").textContent=result.note;
    $("result").classList.remove("hidden");status("Your video is ready.");$("result").scrollIntoView({behavior:"smooth"});
  }catch(e){status(e.message);}finally{$("renderBtn").disabled=false;}
});
if("serviceWorker"in navigator)window.addEventListener("load",()=>navigator.serviceWorker.register("/sw.js").catch(()=>{}));