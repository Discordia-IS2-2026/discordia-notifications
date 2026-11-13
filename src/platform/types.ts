export type PlatformStatus = 'operational' | 'degraded' | 'maintenance';

export interface PlatformIncident {
  id: string;
  title: string;
  description: string;
  affectedServices: string[];
  status: Exclude<PlatformStatus, 'operational'>;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface IncidentRepository {
  listIncidents(): Promise<PlatformIncident[]>;
  saveIncident(incident: PlatformIncident): Promise<void>;
  resolveIncident(id: string, staffId: string): Promise<PlatformIncident | null>;
  deleteIncident(id: string): Promise<boolean>;
}
