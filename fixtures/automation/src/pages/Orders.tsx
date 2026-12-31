import { useState } from 'react';
import { orders } from '../data';

export function Orders() {
  const [query, setQuery] = useState('');
  const shown = orders.filter((order) => order.part.toLowerCase().includes(query.toLowerCase()));
  return (
    <>
      <h1>Orders</h1>
      <input type="text" value={query} onChange={(event) => setQuery(event.target.value)} />
      <p id="c-fakeheading"><b style={{ fontSize: 24 }}>Late orders</b></p>
      <p>Two orders are late and need a decision from the store lead today.</p>
      <p>To see them all <a id="c-clickhere" href="/orders">click here</a>.</p>
      <button id="c-expanded" type="button" aria-expanded="false" onClick={(e) => { document.getElementById('c-panel')!.hidden = false; void e; }}>Filters</button>
      <div id="c-panel" hidden>Filter by state</div>
      <ul>
        {shown.map((order) => (
          <li key={order.id}>
            {order.id}: {order.quantity} x {order.part} ({order.state})
          </li>
        ))}
      </ul>
    </>
  );
}
