// Show the player once the video file answers; until then the "on its way" card stays.
// A HEAD request (not the <video> error event) decides, because a missing file in Safari
// can leave the element stalled without firing an error. The URL, with its cache-busting
// version, comes from the HTML (not cached at the edge), so this file never needs to change.
(function () {
  var video = document.getElementById("demo");
  var pending = document.getElementById("pending");
  var source = video.querySelector("source");
  var src = source.getAttribute("src").split("#")[0];
  fetch(src, { method: "HEAD", cache: "no-store" })
    .then(function (res) {
      var type = res.headers.get("content-type") || "";
      if (!res.ok || type.indexOf("video/") !== 0) return;
      video.hidden = false;
      pending.hidden = true;
    })
    .catch(function () { /* stay on the pending card */ });
})();
