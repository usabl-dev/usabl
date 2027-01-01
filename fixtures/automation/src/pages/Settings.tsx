import { useState } from 'react';

export function Settings() {
  const [saved, setSaved] = useState(false);
  return (
    <>
      <h1>Settings</h1>
      <form onSubmit={(event) => { event.preventDefault(); setSaved(true); }}>
        <label htmlFor="site">Site name</label>
        <input id="site" type="text" defaultValue="North store" />
        <input id="c-placeholder" type="text" placeholder="Phone number" />
        <button id="c-nofocus" type="button" className="nofocus">Reset</button>
        <style>{'.nofocus:focus{outline:none}'}</style>
        <button type="submit">Save</button>
      </form>
      <p role="status">{saved ? 'Settings saved.' : ''}</p>
      <p className="hint">Changes apply to every user of this site.</p>
    </>
  );
}
