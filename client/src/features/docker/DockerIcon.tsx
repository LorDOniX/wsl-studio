/** Ikona velryby s kontejnery (styl lucide: obrys, currentColor). */
export function DockerIcon({ size = 24, class: cls }: { size?: number | string; class?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      class={cls}
      aria-hidden="true"
    >
      <rect x="3.5" y="9" width="3.4" height="3" rx="0.3" />
      <rect x="6.9" y="9" width="3.4" height="3" rx="0.3" />
      <rect x="10.3" y="9" width="3.4" height="3" rx="0.3" />
      <rect x="6.9" y="6" width="3.4" height="3" rx="0.3" />
      <rect x="10.3" y="6" width="3.4" height="3" rx="0.3" />
      <rect x="10.3" y="3" width="3.4" height="3" rx="0.3" />
      <path d="M1.5 12h15.2c.4-1.3 1.3-2.1 2.3-2.4.3.6.4 1.3.2 1.9.9-.3 2.1-.2 3.3.5-.7 1-1.7 1.5-2.9 1.5-1.4 4.3-5.4 7-10.2 7-4.2 0-7.2-2.6-7.9-6.9z" />
    </svg>
  );
}
