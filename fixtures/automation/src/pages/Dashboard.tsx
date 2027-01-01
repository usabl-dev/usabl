import { useState } from 'react';
import { IconButton } from '../components/IconButton';
import { orders, parts } from '../data';

export function Dashboard() {
  const [refreshed, setRefreshed] = useState(0);
  return (
    <>
      <h1>Dashboard</h1>
      <IconButton
        label="Refresh totals"
        path="M12 5a7 7 0 1 0 7 7h-2a5 5 0 1 1-5-5v3l5-4-5-4z"
        onClick={() => setRefreshed((count) => count + 1)}
      />
      <p role="status">{refreshed === 0 ? 'Totals are current.' : `Totals refreshed ${refreshed} times.`}</p>
      <div id="c-divbutton" className="icon" onClick={() => setRefreshed(9)}>Export totals</div>
      <div id="c-rolebutton" role="button" tabIndex={0} onClick={() => setRefreshed(8)}>Archive totals</div>
      <img id="c-filenamealt" src="/favicon.svg" alt="IMG_2034.png" width="40" height="40" />
      <dl>
        <dt>Parts</dt>
        <dd>{parts.length}</dd>
        <dt>Open orders</dt>
        <dd>{orders.filter((order) => order.state === 'Open').length}</dd>
      </dl>
    </>
  );
}
