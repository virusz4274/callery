import Image from 'next/image';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

type LogoProps = Omit<ComponentProps<'span'>, 'children'> & { alt?: string };

export function Logo({ className, alt = '', ...props }: LogoProps) {
  return (
    <span
      {...props}
      className={cn('relative inline-block size-8 shrink-0 overflow-hidden align-middle', className)}
    >
      <Image
        src="/brand/callery-logo.png"
        alt={alt}
        fill
        sizes="72px"
        loading="eager"
        className="object-contain"
      />
    </span>
  );
}

export function Wordmark({ className, alt = 'Callery', ...props }: LogoProps) {
  return (
    <span {...props} className={cn('inline-block w-28 shrink-0 align-middle', className)}>
      <Image
        src="/brand/callery-wordmark.png"
        alt={alt}
        width={600}
        height={163}
        sizes="112px"
        className="brand-wordmark-light block h-auto w-full"
      />
      <Image
        src="/brand/callery-wordmark-dark.png"
        alt={alt}
        width={600}
        height={163}
        sizes="112px"
        className="brand-wordmark-dark hidden h-auto w-full"
      />
    </span>
  );
}
