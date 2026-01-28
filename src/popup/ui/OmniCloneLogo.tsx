import React from "react";

export function OmniCloneLogo(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" {...props}>
      <rect width="64" height="64" rx="18" fill="currentColor" />
      <rect x="18" y="10" width="36" height="44" rx="9" fill="#fff" opacity="0.55" />
      <rect x="10" y="16" width="36" height="44" rx="9" fill="#fff" />
      <path d="M28 52L16 40H21V28H35V40H40L28 52Z" fill="currentColor" />
    </svg>
  );
}
