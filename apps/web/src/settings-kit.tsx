/** The look of a settings screen: a titled section, its buttons and its fields. */
import type { ReactNode } from 'react';

export function Section({ title, children, right, testId }: { title: string; children: ReactNode; right?: ReactNode; testId?: string }) {
  return (
    <section className="border-t border-line py-5" data-testid={testId}>
      <div className="mb-3 flex items-center gap-2">
        <h2 className="flex-1 text-[14px] font-semibold">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

export const btn = 'h-8 rounded-lg px-3 text-[13px] font-medium disabled:opacity-50';
export const primary = `${btn} bg-primary text-on-primary hover:bg-primary-hover`;
export const outline = `${btn} border border-line hover:bg-hover`;
export const field = 'h-8 min-w-0 flex-1 rounded-lg border border-line bg-bg px-2.5 text-[13px] outline-none focus:border-accent';
