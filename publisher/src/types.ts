export interface Envelope<T> {
  readonly success: boolean;
  readonly message?: string;
  readonly data: T;
}

export type AppType = 'public' | 'private';
export type AppKind = 'embedded' | 'extension' | 'no_ui' | 'web_pixel' | 'flow';

export type VersionStatus =
  | 'draft'
  | 'submitted'
  | 'in_review'
  | 'changes_requested'
  | 'awaiting_reply'
  | 'approved'
  | 'rejected'
  | 'published'
  | 'suspended'
  | 'disabled'
  | 'archived';

export type VersionTrack = 'dev' | 'draft' | 'stable';

export interface CreateApplicationRequest {
  readonly name: string;
  readonly description: string;
  readonly categoryIds: readonly string[];
  readonly contactEmail?: string;
  readonly redirectUri?: string;
  readonly tags?: readonly string[];
  readonly icon?: string;
  readonly scopeIds?: readonly string[];
  readonly appType?: AppType;
  readonly merchantIds?: readonly string[];
  readonly appKind?: AppKind;
}

export interface UpdateApplicationRequest {
  readonly name?: string;
  readonly slug?: string;
  readonly categoryIds?: readonly string[];
  readonly tags?: readonly string[];
  readonly shortDescription?: string;
  readonly description?: string;
  readonly searchKeywords?: string;
}

export interface Application {
  readonly id: string;
  readonly name: string;
  readonly slug?: string;
  readonly status: string;
  readonly appType?: AppType;
  readonly appKind?: AppKind;
  readonly clientId?: string;
  readonly developerId?: string;
  readonly redirectUri?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface DeveloperAppVersionSummary {
  readonly id: string;
  readonly version: string;
  readonly changelog?: string;
  readonly status: string;
  readonly buildZipKey?: string;
  readonly submittedAt?: string;
  readonly updatedAt?: string;
}

export interface DeveloperAppListItem {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly appKind?: AppKind;
  readonly slug?: string;
  readonly updatedAt?: string;
  readonly version?: DeveloperAppVersionSummary | null;
}

export interface DeveloperAppsPage {
  readonly applications: readonly DeveloperAppListItem[];
  readonly total: number;
  readonly page: number;
  readonly totalPages?: number;
}

export interface ListDeveloperAppsQuery {
  readonly page?: number;
  readonly limit?: number;
  readonly status?: 'all' | 'draft' | 'submitted' | 'in_review' | 'approved' | 'rejected' | 'published' | 'suspended' | 'disabled';
  readonly search?: string;
}

export interface ManagePrivateMerchantsRequest {
  readonly merchantIds: readonly string[];
  readonly notes?: string;
}

export interface PrivateAppMerchant {
  readonly id: string;
  readonly appId: string;
  readonly merchantId: string;
  readonly addedBy: string | null;
  readonly notes: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AddPrivateMerchantsResult {
  readonly added: number;
  readonly total: number;
}

export interface UploadBuildRequest {
  readonly zip: Uint8Array;
  readonly fileName?: string;
  readonly version?: string;
  readonly changelog?: string;
  readonly scopeIds?: readonly string[];
}

export interface AppVersion {
  readonly id: string;
  readonly appId: string;
  readonly version: string;
  readonly changelog?: string;
  readonly status: VersionStatus;
  readonly track?: VersionTrack;
  readonly buildZipKey?: string;
  readonly buildZipBytes?: string;
  readonly buildChecksum?: string;
  readonly submittedAt?: string;
  readonly approvedAt?: string;
  readonly publishedAt?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface VersionListItem {
  readonly id: string;
  readonly version: string;
  readonly track: VersionTrack;
  readonly status: VersionStatus;
  readonly isActiveStable: boolean;
  readonly changelog?: string;
  readonly createdAt?: string;
  readonly scopes: readonly string[];
}

export interface ListVersionsQuery {
  readonly track?: VersionTrack;
  readonly status?: VersionStatus;
}

export interface PromoteVersionRequest {
  readonly reason?: string;
}

export interface PromoteResult {
  readonly promotionId: string;
}

export interface PromotionProgress {
  readonly install_count: number;
  readonly updated: number;
  readonly pending_reauth: number;
  readonly failed: number;
}

export interface AppCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface CreateWebhookRequest {
  readonly eventName: string;
  readonly webhookUrl: string;
  readonly customHeaders?: Readonly<Record<string, string>>;
}

export interface BulkCreateWebhooksRequest {
  readonly webhookUrl: string;
  readonly eventNames: readonly string[];
  readonly name?: string;
}

export interface WebhookDefault {
  readonly id: string;
  readonly appId: string;
  readonly name?: string;
  readonly eventName: string;
  readonly defaultUrl: string;
  readonly hasSecretKey: boolean;
  readonly customHeaderKeys?: readonly string[];
  readonly description?: string;
  readonly isActive: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface BulkCreateWebhooksResult {
  readonly created: readonly WebhookDefault[];
  readonly skipped: readonly string[];
  readonly errors: readonly { readonly eventName: string; readonly error: string }[];
}

export interface ManifestValidateResult {
  readonly success: boolean;
  readonly errors: readonly unknown[];
}

export const WEBHOOK_TOPICS: readonly string[] = [
  'orders/create', 'orders/updated', 'orders/paid', 'orders/fulfilled', 'orders/cancelled', 'orders/partially_fulfilled',
  'orders/delete', 'orders/edited', 'orders/placed_on_hold', 'orders/hold_released', 'refunds/create',
  'fulfillments/create', 'fulfillments/update',
  'returns/request', 'returns/create', 'returns/approve', 'returns/decline', 'returns/delivery_update', 'returns/process',
  'returns/refund', 'returns/close',
  'products/create', 'products/update', 'products/delete',
  'collections/create', 'collections/update', 'collections/delete',
  'reviews/create', 'reviews/update',
  'customers/create', 'customers/update', 'customers/delete', 'customers/enable', 'customers/disable',
  'variants/create', 'variants/delete',
  'inventory_levels/update', 'inventory_levels/connect', 'inventory_levels/disconnect',
  'inventory_items/create', 'inventory_items/update', 'inventory_items/delete',
  'locations/create', 'locations/update', 'locations/delete',
  'carts/create', 'carts/update', 'checkouts/create', 'checkouts/update',
  'disputes/create', 'disputes/update', 'draft_orders/create', 'draft_orders/update',
  'customers_marketing_consent/update', 'loyalty/points_credited', 'loyalty/points_debited',
  'app/uninstalled', 'customers/data_request', 'customers/redact', 'shop/redact',
];
