import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import type { Row } from '@tanstack/react-table';
import { MemoizedTableRow, SelectionCheckbox, LoadingRow } from './DataTableComponents';

// Mock the cn utility
jest.mock('~/utils', () => ({
  cn: (...classes: (string | undefined | boolean)[]) => classes.filter(Boolean).join(' '),
  logger: {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

// Mock the Checkbox component
jest.mock('../Checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    'aria-label': ariaLabel,
  }: {
    checked: boolean;
    onCheckedChange: (value: boolean) => void;
    'aria-label': string;
  }) => (
    <input
      type="checkbox"
      checked={checked}
      onChange={(e) => onCheckedChange(e.target.checked)}
      aria-label={ariaLabel}
      data-testid="checkbox-input"
    />
  ),
}));

// Mock the Table components
jest.mock('../Table', () => ({
  TableCell: ({
    children,
    className,
    style,
    ...rest
  }: React.TdHTMLAttributes<HTMLTableCellElement>) => (
    <td data-testid="table-cell" className={className} style={style} {...rest}>
      {children}
    </td>
  ),
  TableRow: ({
    children,
    className,
    'data-state': dataState,
    'data-index': dataIndex,
    style,
  }: {
    children?: React.ReactNode;
    className?: string;
    'data-state'?: string;
    'data-index'?: number;
    style?: React.CSSProperties;
  }) => (
    <tr
      data-testid="table-row"
      className={className}
      data-state={dataState}
      data-index={dataIndex}
      style={style}
    >
      {children}
    </tr>
  ),
  TableRowHeader: ({
    children,
    className,
    style,
  }: {
    children?: React.ReactNode;
    className?: string;
    style?: React.CSSProperties;
  }) => (
    <th data-testid="table-row-header" className={className} style={style}>
      {children}
    </th>
  ),
}));

describe('DataTableComponents', () => {
  describe('SelectionCheckbox', () => {
    it('should render checkbox with correct aria-label', () => {
      render(<SelectionCheckbox checked={false} onChange={jest.fn()} ariaLabel="Select row 1" />);

      const checkbox = screen.getByRole('checkbox');
      expect(checkbox).toHaveAttribute('aria-label', 'Select row 1');
    });

    it('should render in checked state', () => {
      render(<SelectionCheckbox checked={true} onChange={jest.fn()} ariaLabel="Select row" />);

      const checkbox = screen.getByRole('checkbox');
      expect(checkbox).toBeChecked();
    });

    it('should render in unchecked state', () => {
      render(<SelectionCheckbox checked={false} onChange={jest.fn()} ariaLabel="Select row" />);

      const checkbox = screen.getByRole('checkbox');
      expect(checkbox).not.toBeChecked();
    });

    it('should call onChange when clicked', () => {
      const mockOnChange = jest.fn();
      render(<SelectionCheckbox checked={false} onChange={mockOnChange} ariaLabel="Select row" />);

      const checkbox = screen.getByRole('checkbox');
      fireEvent.click(checkbox);

      expect(mockOnChange).toHaveBeenCalledWith(true);
    });

    it('should call onChange with false when unchecking', () => {
      const mockOnChange = jest.fn();
      render(<SelectionCheckbox checked={true} onChange={mockOnChange} ariaLabel="Select row" />);

      const checkbox = screen.getByRole('checkbox');
      fireEvent.click(checkbox);

      expect(mockOnChange).toHaveBeenCalledWith(false);
    });

    it('should expose one native checkbox control', () => {
      render(<SelectionCheckbox checked={false} onChange={jest.fn()} ariaLabel="Select row" />);

      expect(screen.getByRole('checkbox')).toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('should stop event propagation on click', () => {
      const mockOnChange = jest.fn();
      const mockParentClick = jest.fn();

      render(
        <div onClick={mockParentClick}>
          <SelectionCheckbox checked={false} onChange={mockOnChange} ariaLabel="Select row" />
        </div>,
      );

      const checkbox = screen.getByRole('checkbox');
      fireEvent.click(checkbox);

      expect(mockOnChange).toHaveBeenCalled();
      expect(mockParentClick).not.toHaveBeenCalled();
    });

    it('should stop event propagation on keydown', () => {
      const mockOnChange = jest.fn();
      const mockParentKeyDown = jest.fn();

      render(
        <div onKeyDown={mockParentKeyDown}>
          <SelectionCheckbox checked={false} onChange={mockOnChange} ariaLabel="Select row" />
        </div>,
      );

      const checkbox = screen.getByRole('checkbox');
      fireEvent.keyDown(checkbox, { key: 'Enter' });

      expect(mockOnChange).not.toHaveBeenCalled();
      expect(mockParentKeyDown).not.toHaveBeenCalled();
    });

    it('should remain keyboard focusable', () => {
      render(<SelectionCheckbox checked={false} onChange={jest.fn()} ariaLabel="Select row" />);

      const checkbox = screen.getByRole('checkbox');
      expect(checkbox).not.toHaveAttribute('tabindex', '-1');
    });
  });

  describe('LoadingRow', () => {
    it('renders one full-width row with a labelled status and no skeleton', () => {
      render(
        <table>
          <tbody>
            <LoadingRow colSpan={3} label="Loading..." />
          </tbody>
        </table>,
      );

      expect(screen.getAllByTestId('table-row')).toHaveLength(1);
      const status = screen.getByRole('status', { name: 'Loading...' });
      expect(status).toHaveAttribute('colspan', '3');
      expect(screen.queryByTestId('skeleton')).not.toBeInTheDocument();
    });

    it('spans at least one column when there are none', () => {
      render(
        <table>
          <tbody>
            <LoadingRow colSpan={0} label="Loading..." />
          </tbody>
        </table>,
      );

      expect(screen.getByRole('status')).toHaveAttribute('colspan', '1');
    });
  });
});

describe('MemoizedTableRow', () => {
  it('takes a new height when the theme changes the row height of a mounted row', () => {
    const row = { original: {}, getVisibleCells: () => [] } as unknown as Row<
      Record<string, unknown>
    >;
    const renderRow = (height: number) => (
      <table>
        <tbody>
          <MemoizedTableRow row={row} selected={false} style={{ height }} />
        </tbody>
      </table>
    );
    const { container, rerender } = render(renderRow(40));

    rerender(renderRow(37));

    expect((container.querySelector('tr') as HTMLElement).style.height).toBe('37px');
  });
});
