import * as React from 'react';
import * as RadioGroupPrimitive from '@radix-ui/react-radio-group';
import { cn } from '~/utils';

/**
 * One choice of a few where each reads as its own line (`docs/develop/decisions.md`, 2026-12-01): a round mark that is neutral dark
 * when chosen, never the stock blue. Radix supplies the radiogroup pattern: one tab stop, the arrows move the choice, Home and End jump.
 * For two to four short, equal choices, `Radio` (the segmented control) is the shape instead.
 */
const RadioGroup: React.ForwardRefExoticComponent<
  React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Root> &
    React.RefAttributes<HTMLDivElement>
> = React.forwardRef<
  React.ElementRef<typeof RadioGroupPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Root>
>(({ className, ...props }, ref) => (
  <RadioGroupPrimitive.Root ref={ref} className={cn('grid gap-2', className)} {...props} />
));
RadioGroup.displayName = 'RadioGroup';

const RadioGroupItem: React.ForwardRefExoticComponent<
  React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Item> &
    React.RefAttributes<HTMLButtonElement>
> = React.forwardRef<
  React.ElementRef<typeof RadioGroupPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof RadioGroupPrimitive.Item>
>(({ className, ...props }, ref) => (
  <RadioGroupPrimitive.Item
    ref={ref}
    className={cn(
      'peer border-border-xheavy ring-offset-surface-primary focus-visible:ring-text-primary data-[state=checked]:border-text-primary aspect-square h-4 w-4 shrink-0 rounded-full border focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
      className,
    )}
    {...props}
  >
    <RadioGroupPrimitive.Indicator className="flex items-center justify-center">
      <span className="bg-text-primary h-2 w-2 rounded-full" />
    </RadioGroupPrimitive.Indicator>
  </RadioGroupPrimitive.Item>
));
RadioGroupItem.displayName = 'RadioGroupItem';

export { RadioGroup, RadioGroupItem };
