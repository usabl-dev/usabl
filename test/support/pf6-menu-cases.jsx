import { useState } from 'react';
import { Dropdown, DropdownItem, DropdownList, MenuToggle } from '@patternfly/react-core';
import { Table, Thead, Tbody, Tr, Th, Td, ActionsColumn } from '@patternfly/react-table';

export function SlowDropdown() {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  function toggle() {
    setOpen(!open);
    if (!loaded) setTimeout(() => setLoaded(true), 1500);
  }
  return <Dropdown isOpen={open && loaded} onOpenChange={setOpen}
    toggle={ref => <MenuToggle ref={ref} onClick={toggle} isExpanded={open}>Open</MenuToggle>}>
    <DropdownList><DropdownItem>Edit</DropdownItem></DropdownList>
  </Dropdown>;
}

export function ManyActions() {
  return <Table aria-label="Books">
    <Thead><Tr><Th>Name</Th><Th>Actions</Th></Tr></Thead>
    <Tbody>{Array.from({ length: 25 }, (_, i) =>
      <Tr key={i}><Td>Book {i}</Td><Td isActionCell><ActionsColumn items={[{ title: 'Edit' }]} /></Td></Tr>
    )}</Tbody>
  </Table>;
}
