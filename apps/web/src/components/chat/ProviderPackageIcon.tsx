import { useId, useState, type CSSProperties, type ImgHTMLAttributes, type SVGProps } from "react";

import type { ProviderIcon } from "@t3tools/provider-core/client";

import { cn } from "~/lib/utils";

/**
 * A bitmap logo on top of the vector fallback. The remote image cannot inherit
 * `currentColor`, so it is shown as-is and the vector mark covers a failed load.
 */
export function ProviderLogoImage({
  icon,
  iconUrl,
  className,
  ...props
}: {
  readonly icon?: ProviderIcon | undefined;
  readonly iconUrl: string;
} & Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "alt">) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (failedUrl === iconUrl) {
    return icon ? <ProviderPackageIcon icon={icon} className={className} /> : null;
  }
  return (
    <img
      {...props}
      alt=""
      aria-hidden
      className={cn("object-contain", className)}
      decoding="async"
      referrerPolicy="no-referrer"
      src={iconUrl}
      onError={() => setFailedUrl(iconUrl)}
    />
  );
}

export function ProviderPackageIcon({
  icon,
  className,
  ...props
}: { readonly icon: ProviderIcon } & SVGProps<SVGSVGElement>) {
  const gradientId = useId();
  return (
    <svg
      {...props}
      viewBox={icon.viewBox}
      fill="none"
      data-provider-package-icon
      className={cn("fill-(--icon-light) dark:fill-(--icon-dark)", className)}
      style={
        {
          "--icon-light": icon.fill.light,
          "--icon-dark": icon.fill.dark,
        } as CSSProperties
      }
    >
      {icon.paths.some((path) => path.gradient) ? (
        <defs>
          {icon.paths.map((path, index) =>
            path.gradient ? (
              <linearGradient
                key={path.d}
                id={`${gradientId}-${index}`}
                x1={path.gradient.x1}
                y1={path.gradient.y1}
                x2={path.gradient.x2}
                y2={path.gradient.y2}
                gradientUnits="userSpaceOnUse"
              >
                {path.gradient.stops.map((stop) => (
                  <stop key={stop.offset} offset={stop.offset} stopColor={stop.color} />
                ))}
              </linearGradient>
            ) : null,
          )}
        </defs>
      ) : null}
      {icon.paths.map((path, index) => (
        <path
          key={path.d}
          d={path.d}
          fillRule={path.fillRule}
          fill={path.gradient ? `url(#${gradientId}-${index})` : undefined}
          data-icon-detail={path.fill ? true : undefined}
          className={path.fill ? "fill-(--path-light) dark:fill-(--path-dark)" : undefined}
          style={
            path.fill
              ? ({
                  "--path-light": path.fill.light,
                  "--path-dark": path.fill.dark,
                } as CSSProperties)
              : undefined
          }
        />
      ))}
    </svg>
  );
}
