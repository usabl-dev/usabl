import type { ReactNode } from 'react';
import { NavLink } from 'react-router';

export function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <header className="top">
        <strong>Parts Tracker</strong>
        <nav aria-label="Main">
          <NavLink to="/">Dashboard</NavLink>
          <NavLink to="/parts">Parts</NavLink>
          <NavLink to="/orders">Orders</NavLink>
          <NavLink to="/settings">Settings</NavLink>
        </nav>
      </header>
      <main>{children}</main>
    </>
  );
}
