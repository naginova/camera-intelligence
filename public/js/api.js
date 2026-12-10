async function request(method, url, body) {
  const options = { method, headers: {} };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, options);
  } catch {
    throw new Error('Unable to reach the server. Check that the console service is running.');
  }
  if (res.status === 204) return null;

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `Request failed (HTTP ${res.status}).`);
    error.field = data.field;
    throw error;
  }
  return data;
}

const cameraUrl = (id) => `/api/cameras/${encodeURIComponent(id)}`;

export const api = {
  listCameras: () => request('GET', '/api/cameras'),
  createCamera: (camera) => request('POST', '/api/cameras', camera),
  updateCamera: (id, camera) => request('PUT', cameraUrl(id), camera),
  deleteCamera: (id) => request('DELETE', cameraUrl(id)),

  getSettings: () => request('GET', '/api/settings'),
  updateSettings: (settings) => request('PUT', '/api/settings', settings),

  listRecordings: () => request('GET', '/api/recordings'),
  startRecording: (cameraId, trigger = 'manual') => request('POST', `${cameraUrl(cameraId)}/recordings`, { trigger }),
  stopRecording: (id) => request('POST', `/api/recordings/${encodeURIComponent(id)}/stop`),
  deleteRecording: (id) => request('DELETE', `/api/recordings/${encodeURIComponent(id)}`),
};
