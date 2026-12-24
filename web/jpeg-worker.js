// JPEG 만들기 일꾼 (jpeg.js가 부름)
onmessage = async e => {
  const { id, src, quality } = e.data;
  try {
    const c = new OffscreenCanvas(src.width, src.height), x = c.getContext('2d', { willReadFrequently: true });
    if (src instanceof ImageData) x.putImageData(src, 0, 0); else { x.drawImage(src, 0, 0); src.close(); }
    postMessage({ id, blob: await c.convertToBlob({ type: 'image/jpeg', quality }) });
  } catch (err) { postMessage({ id, err: err.message || String(err) }); }
};
