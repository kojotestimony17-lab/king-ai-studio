async function generateVideo(){
 const prompt=$("videoPrompt").value.trim();

 if(!prompt){
  showMessage("videoMessage","Describe the video you want to create.","error");
  return;
 }

 if(prompt.length<5){
  showMessage("videoMessage","Your description must contain at least 5 characters.","error");
  return;
 }

 const button=$("videoGenerate");
 button.disabled=true;
 button.textContent="Submitting to Vaideo…";

 $("videoPreview").innerHTML=
  '<div class="preview-placeholder"><span class="big">⏳</span>Submitting your video request…</div>';

 $("videoActions").hidden=true;
 $("videoJobInfo").textContent="Connecting securely to Vaideo…";
 currentVideoUrl="";

 showMessage("videoMessage","Preparing your video request…");

 const duration=Number($("videoDuration").value);
 const style=$("videoStyle").value;
 const ratio=$("videoRatio").value;
 const negative=$("videoNegative").value.trim();

 const finalPrompt=prompt+
  "\nVisual style: "+style+
  (negative?"\nAvoid: "+negative:"");

 const payload={
  prompt:finalPrompt,
  duration_sec:duration,
  aspect_ratio:ratio,
  style:style,
  language:"en",
  subtitles:true,
  ai_images:false
 };

 try{
  const created=await postAuthenticatedFunction(API.video,payload);

  const videoId=created.video_id;

  if(!videoId){
   throw new Error("Vaideo did not return a video ID.");
  }

  $("videoJobInfo").textContent=
   "Your video is queued. Job ID: "+videoId;

  showMessage(
   "videoMessage",
   "Video submitted successfully. Vaideo is now creating it."
  );

  let completed=false;

  for(let attempt=0;attempt<30;attempt++){
   await sleep(20000);

   const statusData=await checkVideoStatus(videoId);
   const status=String(statusData.status||"queued").toLowerCase();

   const progress=Number(statusData.progress||0);

   $("videoJobInfo").textContent=
    "Vaideo status: "+status+
    " · "+progress+"% complete"+
    " · Check "+(attempt+1)+"/30";

   if(status==="failed"){
    throw new Error(
     statusData.error||"Vaideo could not complete your video. Failed videos are refunded by Vaideo."
    );
   }

   if(status==="completed"){
    currentVideoUrl=statusData.video_url||"";

    if(!currentVideoUrl){
     throw new Error("Video completed but no download link was returned.");
    }

    completed=true;
    break;
   }

   button.textContent="Creating video… "+progress+"%";
  }

  if(!completed){
   $("videoJobInfo").textContent=
    "Your video is still processing. Your request was submitted. You can check its status again later using its ID: "+videoId;

   showMessage(
    "videoMessage",
    "Vaideo is still processing your video. It may take several minutes.",
    "success"
   );
   return;
  }

  if(!/^https?:\/\//i.test(currentVideoUrl)){
   throw new Error("Vaideo returned an invalid video link.");
  }

  $("videoPreview").innerHTML="";

  const video=document.createElement("video");
  video.src=currentVideoUrl;
  video.controls=true;
  video.playsInline=true;
  video.preload="metadata";

  $("videoPreview").appendChild(video);

  $("videoDownload").href=currentVideoUrl;
  $("videoActions").hidden=false;

  $("videoJobInfo").textContent="Your Vaideo video is ready.";

  showMessage(
   "videoMessage",
   "Your video has been generated successfully!",
   "success"
  );

  addGeneration();

 }catch(error){
  $("videoPreview").innerHTML=
   '<div class="preview-placeholder"><span class="big">⚠️</span>Video generation did not complete.</div>';

  $("videoJobInfo").textContent=error.message;
  showMessage("videoMessage",error.message,"error");

 }finally{
  button.disabled=false;
  button.textContent="🎥 Generate Video";
 }
}
