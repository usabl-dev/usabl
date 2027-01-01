interface IconButtonProps {
  label: string;
  path: string;
  onClick: () => void;
}

export function IconButton({ label, path, onClick }: IconButtonProps) {
  return (
    <button type="button" className="icon" aria-label={label} onClick={onClick}>
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
        <path d={path} fill="currentColor" />
      </svg>
    </button>
  );
}
