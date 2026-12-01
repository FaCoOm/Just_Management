const BRAND_PREFIX_PATTERN = /^(mujo|latte lounge|the alley|the crest|the opera)\s*[-:]?\s*/i;

export interface ListingRoomMappingRecord {
  room_id: string;
  room: {
    property_id: string;
  };
}

export interface ChannelListingRecord {
  id: string;
  title: string;
  listing_room_mappings: ListingRoomMappingRecord[];
}

export interface ChannelListingAliasRecord {
  channel_listing_id: string;
  channel_listing: ChannelListingRecord;
}

export interface ListingResolutionResult {
  listingId: string;
  propertyId: string;
  roomId: string;
  method: "provider-id" | "alias" | "exact" | "fuzzy";
}

export interface ListingResolutionError {
  code: "AMBIGUOUS_LISTING_MATCH" | "UNRESOLVED_LISTING";
  reason: string;
}

export interface ListingResolutionTx {
  channel_listing_aliases: {
    findMany(args: {
      where: {
        external_account_id: string;
        alias_value: string;
        status?: string;
        archived_at?: null;
      };
      include: {
        channel_listing: {
          include: {
            listing_room_mappings: {
              where?: { status: string; archived_at: null };
              orderBy?: { sort_order: "asc" };
              include: {
                room: true;
              };
            };
          };
        };
      };
    }): Promise<ChannelListingAliasRecord[]>;
    upsert(args: {
      where: {
        channel_listing_id_alias_value: {
          channel_listing_id: string;
          alias_value: string;
        };
      };
      update: Record<string, never>;
      create: {
        channel_listing_id: string;
        external_account_id: string;
        alias_value: string;
        alias_type: string;
      };
    }): Promise<unknown>;
  };
  channel_listings: {
    findMany(args: {
      where: {
        external_account_id: string;
        title?: string;
        provider_listing_id?: string;
      };
      include: {
        listing_room_mappings: {
          where?: { status: string; archived_at: null };
          orderBy?: { sort_order: "asc" };
          include: {
            room: true;
          };
        };
      };
    }): Promise<ChannelListingRecord[]>;
  };
}

export function normalizeListingTitle(title: string | null | undefined): string {
  if (!title) {
    return "";
  }

  return title
    .toLowerCase()
    .replace(BRAND_PREFIX_PATTERN, "")
    .replace(/\s+/g, " ")
    .trim();
}

function toResolutionResult(listing: ChannelListingRecord, method: ListingResolutionResult["method"]): { resolution: ListingResolutionResult | null; error: ListingResolutionError | null } {
  if (listing.listing_room_mappings.length > 1) {
    return {
      resolution: null,
      error: {
        code: "AMBIGUOUS_LISTING_MATCH",
        reason: `Listing ${listing.id} maps to multiple active rooms; reservation allocation requires review.`,
      },
    };
  }
  const mapping = listing.listing_room_mappings[0];
  if (!mapping) {
    return { resolution: null, error: null };
  }

  return {
    resolution: {
      listingId: listing.id,
      propertyId: mapping.room.property_id,
      roomId: mapping.room_id,
      method,
    },
    error: null,
  };
}

function formatCandidateTitles(candidates: ChannelListingRecord[]): string {
  const titles = Array.from(new Set(candidates.map((candidate) => candidate.title))).slice(0, 3);
  return titles.join(", ");
}

export async function resolveReservationListing(
  tx: ListingResolutionTx,
  externalAccountId: string,
  listingTitle: string,
  providerListingId?: string | null,
  createAlias = true,
): Promise<{ resolution: ListingResolutionResult | null; error: ListingResolutionError | null }> {
  const include = { listing_room_mappings: {
    where: { status: "active", archived_at: null },
    orderBy: { sort_order: "asc" as const },
    include: { room: true as const },
  } };
  if (providerListingId) {
    const listings = await tx.channel_listings.findMany({
      where: { external_account_id: externalAccountId, provider_listing_id: providerListingId },
      include,
    });
    if (listings.length > 1) {
      return { resolution: null, error: { code: "AMBIGUOUS_LISTING_MATCH", reason: "Multiple provider listing identifier matches." } };
    }
    if (listings.length === 1) {
      return toResolutionResult(listings[0], "provider-id");
    }
    return { resolution: null, error: { code: "UNRESOLVED_LISTING", reason: "Provider listing identifier was not found in the source account." } };
  }
  if (!listingTitle.trim()) return { resolution: null, error: null };
  const aliases = await tx.channel_listing_aliases.findMany({
    where: {
      external_account_id: externalAccountId,
      alias_value: listingTitle,
      status: "active",
      archived_at: null,
    },
    include: {
      channel_listing: {
        include,
      },
    },
  });

  if (aliases.length > 1) {
    return {
      resolution: null,
      error: {
        code: "AMBIGUOUS_LISTING_MATCH",
        reason: `Multiple alias matches found for listing title: ${listingTitle}`,
      },
    };
  }

  if (aliases.length === 1) {
    const aliasResolution = toResolutionResult(aliases[0].channel_listing, "alias");
    if (aliasResolution.resolution || aliasResolution.error) {
      return aliasResolution;
    }
  }

  const exactListings = await tx.channel_listings.findMany({
    where: {
      external_account_id: externalAccountId,
      title: listingTitle,
    },
    include,
  });

  if (exactListings.length > 1) {
    return {
      resolution: null,
      error: {
        code: "AMBIGUOUS_LISTING_MATCH",
        reason: `Multiple listing matches found for title: ${listingTitle}`,
      },
    };
  }

  if (exactListings.length === 1) {
    const exactResolution = toResolutionResult(exactListings[0], "exact");
    if (exactResolution.resolution || exactResolution.error) {
      return exactResolution;
    }
  }

  const normalizedTitle = normalizeListingTitle(listingTitle);
  const accountListings = await tx.channel_listings.findMany({
    where: { external_account_id: externalAccountId },
    include,
  });
  const listingsByNormalizedTitle = new Map<string, ChannelListingRecord[]>();

  for (const listing of accountListings) {
    const normalizedListingTitle = normalizeListingTitle(listing.title);
    const existing = listingsByNormalizedTitle.get(normalizedListingTitle) ?? [];
    existing.push(listing);
    listingsByNormalizedTitle.set(normalizedListingTitle, existing);
  }

  const fuzzyMatches = listingsByNormalizedTitle.get(normalizedTitle) ?? [];

  if (fuzzyMatches.length === 0) {
    return { resolution: null, error: null };
  }

  if (fuzzyMatches.length > 1) {
    return {
      resolution: null,
      error: {
        code: "AMBIGUOUS_LISTING_MATCH",
        reason: `Ambiguous normalized listing match for title: ${listingTitle}. Candidates: ${formatCandidateTitles(fuzzyMatches)}`,
      },
    };
  }

  const result = toResolutionResult(fuzzyMatches[0], "fuzzy");
  const fuzzyResolution = result.resolution;
  if (!fuzzyResolution) {
    return result;
  }

  if (createAlias) await tx.channel_listing_aliases.upsert({
    where: {
      channel_listing_id_alias_value: {
        channel_listing_id: fuzzyResolution.listingId,
        alias_value: listingTitle,
      },
    },
    update: {},
    create: {
      channel_listing_id: fuzzyResolution.listingId,
      external_account_id: externalAccountId,
      alias_value: listingTitle,
      alias_type: "auto",
    },
  });

  return result;
}
