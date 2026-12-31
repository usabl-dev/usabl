import { useState } from 'react';
import { IconButton } from '../components/IconButton';
import { parts as initial } from '../data';

export function Parts() {
  const [parts, setParts] = useState(initial);
  return (
    <>
      <h1>Parts</h1>
      <button id="c-labelname" type="button" aria-label="Submit form">Save list</button>
      <button id="c-small1" type="button" style={{ width: 16, height: 14, padding: 0, border: 0, fontSize: 8 }}>Up</button>
      <button id="c-small2" type="button" style={{ width: 16, height: 14, padding: 0, border: 0, fontSize: 8 }}>Dn</button>
      <table id="c-noheaders"><tbody>
        <tr><td><b>Site</b></td><td><b>Shelf</b></td><td><b>Count</b></td><td><b>Note</b></td></tr>
        <tr><td>North</td><td>A1</td><td>4</td><td>ok</td></tr>
        <tr><td>South</td><td>B1</td><td>6</td><td>ok</td></tr>
        <tr><td>East</td><td>C1</td><td>7</td><td>ok</td></tr>
      </tbody></table>
      <table>
        <thead>
          <tr><th scope="col">ID</th><th scope="col">Name</th><th scope="col">Stock</th><th scope="col">Actions</th></tr>
        </thead>
        <tbody>
          {parts.map((part) => (
            <tr key={part.id}>
              <td>{part.id}</td>
              <td>{part.name}</td>
              <td>{part.stock}</td>
              <td>
                <IconButton
                  label={`Remove ${part.name}`}
                  path="M6 7h12l-1 14H7L6 7zm3-3h6l1 2H8l1-2z"
                  onClick={() => setParts((list) => list.filter((entry) => entry.id !== part.id))}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
