const params = new URLSearchParams(location.search);
const input = document.getElementById('server');
const err = document.getElementById('err');
const btn = document.getElementById('go');
input.value = params.get('server') || '';
err.textContent = params.get('error') || '';

document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  btn.disabled = true;
  err.textContent = '';
  const r = await window.bdxSetup.save(input.value);
  if (!r.ok) {
    err.textContent = r.error;
    btn.disabled = false;
  }
});
