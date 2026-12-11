import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import { formatDay } from '~/utils/format';
import LocalizedDateRangePicker from '../LocalizedDateRangePicker';

const labels = {
  apply: 'Apply',
  cancel: 'Cancel',
  endDate: 'End date',
  invalidRange: 'Invalid range',
  startDate: 'Start date',
};
// A range always shows the year: 28 Dec to 3 Jan is ambiguous without it.
const always = { year: 'always' as const };
const triggerName = `${formatDay(new Date(2026, 2, 4), 'de-DE', always)} - ${formatDay(new Date(2026, 2, 9), 'de-DE', always)}`;

function renderPicker(onSelectDateRange = jest.fn()) {
  render(
    <LocalizedDateRangePicker
      endDate={new Date(2026, 2, 9, 17)}
      futureDatesDisabled={false}
      labels={labels}
      locale="de-DE"
      maxRangeLength={10}
      onSelectDateRange={onSelectDateRange}
      placeholder="Select dates"
      startDate={new Date(2026, 2, 4, 9)}
    />,
  );
}

describe('LocalizedDateRangePicker', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date(2026, 5, 15, 12));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('shows the year on both days of a range across the new year', () => {
    render(
      <LocalizedDateRangePicker
        endDate={new Date(2027, 0, 3, 17)}
        futureDatesDisabled={false}
        labels={labels}
        locale="en-US"
        maxRangeLength={30}
        onSelectDateRange={jest.fn()}
        placeholder="Select dates"
        startDate={new Date(2026, 11, 28, 9)}
      />,
    );
    expect(screen.getByText('Dec 28, 2026 - Jan 3, 2027')).toBeInTheDocument();
  });

  it('formats the range with the active locale and exposes localized labels', () => {
    renderPicker();

    fireEvent.click(screen.getByRole('button', { name: triggerName }));

    expect(screen.getByLabelText(labels.startDate)).toHaveAttribute('lang', 'de-DE');
    expect(screen.getByLabelText(labels.endDate)).toHaveAttribute('lang', 'de-DE');
    expect(screen.getByRole('button', { name: labels.apply })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: labels.cancel })).toBeInTheDocument();
  });

  it('validates the range and returns complete local calendar days', () => {
    const onSelectDateRange = jest.fn();
    renderPicker(onSelectDateRange);
    fireEvent.click(screen.getByRole('button', { name: triggerName }));

    fireEvent.change(screen.getByLabelText(labels.endDate), { target: { value: '2026-03-14' } });
    expect(screen.getByText(labels.invalidRange)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: labels.apply })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(labels.endDate), { target: { value: '2026-03-10' } });
    fireEvent.click(screen.getByRole('button', { name: labels.apply }));

    const [startDate, endDate] = onSelectDateRange.mock.calls[0] as [Date, Date];
    expect([startDate.getFullYear(), startDate.getMonth(), startDate.getDate()]).toEqual([
      2026, 2, 4,
    ]);
    expect([startDate.getHours(), startDate.getMinutes()]).toEqual([0, 0]);
    expect([endDate.getFullYear(), endDate.getMonth(), endDate.getDate()]).toEqual([2026, 2, 10]);
    expect([endDate.getHours(), endDate.getMinutes(), endDate.getSeconds()]).toEqual([23, 59, 59]);
  });

  it('does not convert an unchanged rolling shortcut to a custom range', () => {
    const onSelectDateRange = jest.fn();
    const startDate = new Date(2026, 7, 1, 15, 30);
    const endDate = new Date(2026, 7, 31, 15, 30);
    const rangeName = `${formatDay(startDate, 'de-DE', always)} - ${formatDay(endDate, 'de-DE', always)}`;
    render(
      <LocalizedDateRangePicker
        endDate={endDate}
        futureDatesDisabled={false}
        labels={labels}
        locale="de-DE"
        maxRangeLength={30}
        onSelectDateRange={onSelectDateRange}
        placeholder="Select dates"
        startDate={startDate}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: rangeName }));
    fireEvent.click(screen.getByRole('button', { name: labels.apply }));

    expect(onSelectDateRange).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: labels.apply })).not.toBeInTheDocument();
  });
});
