/** TENANT-ONLY. One renderer for each entry of the catalog (`SURFACE_CATALOG`); a test holds the two lists equal. */
import type { ComponentType } from 'react';
import type { NodeProps } from './context';
import { ButtonNode, Card, Column, Divider, Image, List, Row, Tabs, Text } from './layout';
import { CheckBox, ChoicePicker, DateTimeInput, TextField } from './inputs';
import {
  BrowserSession,
  CalendarAgenda,
  Facts,
  Gallery,
  LinearIssues,
  MessageDraft,
  ObjectPreview,
  StripeList,
  Table,
} from './vera';
import { CodeRun } from './CodeRun';

export const SURFACE_RENDERERS: Record<string, ComponentType<NodeProps>> = {
  Text,
  Image,
  Row,
  Column,
  List,
  Card,
  Tabs,
  Divider,
  Button: ButtonNode,
  CheckBox,
  TextField,
  ChoicePicker,
  DateTimeInput,
  'vera.ObjectPreview': ObjectPreview,
  'vera.Gallery': Gallery,
  'vera.MessageDraft': MessageDraft,
  'vera.Table': Table,
  'vera.Facts': Facts,
  'vera.LinearIssues': LinearIssues,
  'vera.CalendarAgenda': CalendarAgenda,
  'vera.StripeList': StripeList,
  'vera.BrowserSession': BrowserSession,
  'vera.CodeRun': CodeRun,
};
