import { ChangeDetectionStrategy, Component, computed, effect, DestroyRef, inject, input, OnInit, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { BadgeComponent } from '../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../shared/components/icon/icon.component';
import { getTripStatusLabel, getTripStatusVariant, HotelInfo, TripDetailsResponse } from '../../models/trip-details.model';
import { TripDetailsService } from '../../services/trip-details.service';
import { HotelRequestsService, type DriverItem } from '../../../admin-dashboard/services/hotel-requests.service';
import { NotificationStore } from '../../../../core/stores/notification.store';
import { TranslatePipe } from '../../../../shared/pipes/translate.pipe';
import type { TranslationKey } from '../../../../core/i18n/translations';
import { LanguageService } from '../../../../core/services/language.service';
import { RateTripModalComponent } from '../rate-trip-modal/rate-trip-modal.component';
import { RealTimeService } from '../../../../core/services/real-time.service';
import { bookingTypeKey, bookingTypeOf, compactStatus, unifiedTripStatus } from '../../../hotel-details/models/trip-status';

/** Maps the unified `statusString` onto the legacy status names the badge helpers understand. */
const UNIFIED_TO_LEGACY: Record<string, string> = {
  searching: 'Pending',
  assigned: 'Assigned',
  enroute: 'Accepted',
  onsite: 'Arrived',
  active: 'InProgress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

@Component({
  selector: 'app-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BadgeComponent, IconComponent, TranslatePipe, RateTripModalComponent],
  templateUrl: './details.component.html',
  styleUrl: './details.component.css',
})
export class DetailsComponent implements OnInit {
  private readonly tripDetailsService = inject(TripDetailsService);
  private readonly hotelRequestsService = inject(HotelRequestsService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly notifications = inject(NotificationStore);
  private readonly language = inject(LanguageService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly realTime = inject(RealTimeService);

  readonly data = input.required<TripDetailsResponse>();
  readonly tripRequestId = input.required<string>();
  readonly hotelInfo = input<HotelInfo | null>(null);
  readonly isAdmin = input<boolean>(false);

  readonly statusChanged = output<void>();

  private readonly displayStatus = computed(() => {
    const unified = compactStatus(unifiedTripStatus(this.data()));
    if (unified) return UNIFIED_TO_LEGACY[unified] ?? (unified.includes('cancel') ? 'Cancelled' : this.canonicalStatus(unified));

    const status = this.currentDisplayStatus(this.data());
    if (status === 'Scheduled') return this.data().driver ? 'Assigned' : 'Pending';
    return status;
  });
  protected readonly statusLabel = computed(() => getTripStatusLabel(this.displayStatus()));
  protected readonly statusLabelKey = computed<TranslationKey>(() =>
    this.displayStatus() === 'InProgress' ? 'hotelTrip.statusActive' : this.statusTranslationKey(this.statusLabel())
  );
  protected readonly statusVariant = computed(() => getTripStatusVariant(this.displayStatus()));
  protected readonly bookingTypeKey = computed<TranslationKey>(() => bookingTypeKey(bookingTypeOf(this.data())));
  protected readonly submittedRating = signal<number | null>(null);
  /** Trip rate shown in the card: my own rating first, then the passenger's. */
  protected readonly passengerRating = computed(() => {
    const trip = this.data();
    if (this.submittedRating() != null) return this.submittedRating();
    if (trip.isRatedByMe) return trip.myRating ?? null;
    return trip.isRatedByPassenger ? trip.passengerRating ?? null : null;
  });
  protected readonly passengerRatingComment = computed(() => {
    const trip = this.data();
    const comment = trip.isRatedByMe ? trip.myRatingComment : trip.passengerRatingComment;
    return comment?.trim() || null;
  });
  protected readonly driverRating = computed(() => (this.data().isRatedByDriver ? this.data().driverRatingGiven ?? null : null));
  protected readonly driverRatingComment = computed(() => this.data().driverRatingComment?.trim() || null);
  protected readonly canRateTrip = computed(() =>
    !!this.data().tripId &&
    !!this.data().driver &&
    !this.data().isRatedByMe &&
    this.submittedRating() == null &&
    this.displayStatus() === 'Completed'
  );
  protected readonly showRateModal = signal(false);
  /** Set by SignalR `TripCompleted`; opens the rating once the refreshed trip shows as completed. */
  private readonly rateAfterRefresh = signal(false);
  private readonly openRatingWhenCompleted = effect(() => {
    if (this.rateAfterRefresh() && this.canRateTrip()) {
      this.rateAfterRefresh.set(false);
      this.showRateModal.set(true);
    }
  });
  protected readonly actionStatus = computed(() => this.currentDisplayStatus(this.data()));
  protected readonly hotelProfit = computed(() => {
    const profit = this.data().commissionAmount;
    if (profit == null || Number.isNaN(profit)) {
      return undefined;
    }

    return profit;
  });
  protected readonly canAssignDriver = computed(() =>
    this.isAdmin() &&
    !this.data().driver &&
    !this.isFinishedTrip(this.data()) &&
    (this.isPendingStatus(this.data().unifiedStatus) || this.isScheduledStatus(this.data().unifiedStatus))
  );
  protected readonly canShowScheduledActions = computed(() =>
    this.data().isScheduled &&
    !this.data().startedAt &&
    !this.data().endedAt &&
    !this.isFinishedTrip(this.data())
  );
  protected readonly showActionsMenu = computed(() => this.canShowScheduledActions() || this.canRateTrip());
  protected readonly canShowStatusActions = computed(() =>
    this.isAdmin() &&
    !this.data().endedAt &&
    !this.isFinishedTrip(this.data()) &&
    (this.actionStatus() === 'Accepted' || this.actionStatus() === 'Arrived' || this.actionStatus() === 'InProgress')
  );

  protected readonly actionLoading = signal(false);
  protected readonly showScheduledMenu = signal(false);
  protected readonly cancelLoading = signal(false);

  // Assign driver
  protected readonly drivers = signal<DriverItem[]>([]);
  protected readonly driversLoading = signal(false);
  protected readonly selectedDriverId = signal('');
  protected readonly assignLoading = signal(false);

  ngOnInit(): void {
    this.realTime.tripCompleted$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      this.rateAfterRefresh.set(true);
      this.statusChanged.emit();
    });

    if (this.route.snapshot.queryParamMap.get('rate') === '1' && this.canRateTrip()) {
      this.showRateModal.set(true);
    }

    if (this.canAssignDriver()) {
      this.loadDrivers();
    }
  }

  private loadDrivers(): void {
    this.driversLoading.set(true);
    this.hotelRequestsService.getDrivers(1, 100)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.driversLoading.set(false);
          if (result.isSuccess && result.data) {
            this.drivers.set(result.data.items);
          }
        },
        error: () => this.driversLoading.set(false),
      });
  }

  protected assignDriver(): void {
    const driverId = this.selectedDriverId();
    const tripRequestId = this.tripRequestId();
    if (!driverId || !tripRequestId || this.assignLoading()) return;

    this.assignLoading.set(true);
    this.tripDetailsService.assignDriver(tripRequestId, driverId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.assignLoading.set(false);
          this.selectedDriverId.set('');
          this.notifications.showSuccess('Driver assigned successfully.');
          this.statusChanged.emit();
        },
        error: () => this.assignLoading.set(false),
      });
  }

  protected triggerStatusAction(): void {
    const id = this.tripRequestId();
    const status = this.actionStatus();
    if (!id || this.actionLoading()) return;

    const action =
      status === 'Accepted' ? this.tripDetailsService.markArrived(id) :
      status === 'Arrived' ? this.tripDetailsService.startTrip(id) :
      status === 'InProgress' ? this.tripDetailsService.completeTrip(id) :
      null;

    if (!action) return;

    this.actionLoading.set(true);
    action.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.actionLoading.set(false);
        this.statusChanged.emit();
      },
      error: () => this.actionLoading.set(false),
    });
  }

  protected toggleScheduledMenu(): void {
    this.showScheduledMenu.update(open => !open);
  }

  protected closeScheduledMenu(): void {
    this.showScheduledMenu.set(false);
  }

  protected openRateModal(): void {
    this.closeScheduledMenu();
    this.showRateModal.set(true);
  }

  protected closeRateModal(): void {
    this.showRateModal.set(false);
  }

  protected onRatingSubmitted(rating: number): void {
    this.submittedRating.set(rating);
    this.showRateModal.set(false);
  }

  protected openRescheduleModal(): void {
    this.closeScheduledMenu();
    this.router.navigate(['/home'], {
      queryParams: {
        rescheduleTripRequestId: this.tripRequestId(),
        scheduledAt: this.data().scheduledAt,
      },
    });
  }

  protected cancelTrip(): void {
    const tripRequestId = this.tripRequestId();
    if (!tripRequestId || this.cancelLoading()) return;

    this.closeScheduledMenu();
    this.cancelLoading.set(true);
    this.tripDetailsService.cancelTrip(tripRequestId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          this.cancelLoading.set(false);
          if (result.isSuccess) {
            this.notifications.showSuccess(this.language.translate('tripDetails.cancelSuccess'));
            this.statusChanged.emit();
          } else {
            this.notifications.showError(result.error?.description ?? this.language.translate('tripDetails.cancelError'));
          }
        },
        error: () => {
          this.cancelLoading.set(false);
          this.notifications.showError(this.language.translate('tripDetails.cancelError'));
        },
      });
  }

  protected formatScheduledAt(value: string | null): string {
    if (!value) return '--';
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(value));
  }

  protected formatDateTime(value: string | null): string {
    if (!value) return '--';
    return new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(value));
  }

  protected formatMoney(value: number | undefined): string {
    if (value === undefined || Number.isNaN(value)) return '--';
    return value.toFixed(2);
  }

  private statusTranslationKey(status: string | null | undefined): TranslationKey {
    const normalized = status?.trim().replace(/\s+/g, '') || 'Unknown';
    return `tripDetails.status.${normalized}` as TranslationKey;
  }

  private isCancelledStatus(status: string | null | undefined): boolean {
    return status?.toLowerCase().includes('cancel') ?? false;
  }

  private isCompletedStatus(status: string | null | undefined): boolean {
    return status?.toLowerCase().includes('complete') ?? false;
  }

  private isFinishedStatus(status: string | null | undefined): boolean {
    const normalized = status?.trim().toLowerCase() ?? '';
    return this.isCompletedStatus(normalized) || this.isCancelledStatus(normalized) || normalized === 'rejected';
  }

  private isFinishedTrip(trip: TripDetailsResponse): boolean {
    return !!trip.endedAt || this.isFinishedStatus(this.resolveEffectiveStatus(trip));
  }

  private currentDisplayStatus(trip: TripDetailsResponse): string {
    if (trip.isScheduled && !trip.startedAt && !this.isFinishedTrip(trip) && !trip.endedAt) {
      return 'Scheduled';
    }

    const effectiveStatus = this.resolveEffectiveStatus(trip);
    if (this.isCompletedStatus(effectiveStatus)) return 'Completed';
    if (this.isCancelledStatus(effectiveStatus)) return 'Cancelled';

    return this.canonicalStatus(effectiveStatus);
  }

  private resolveEffectiveStatus(trip: TripDetailsResponse): string {
    const statuses = [
      trip.tripStatusString,
      trip.tripRequestStatusString,
      trip.requestStatusString,
      trip.unifiedStatus,
    ].map(status => status?.trim() ?? '');

    return statuses.find(status => this.isCompletedStatus(status) || this.isCancelledStatus(status)) ??
      statuses.find(status => !!this.normalizeStatus(status)) ??
      '';
  }

  private canonicalStatus(status: string | null | undefined): string {
    switch (this.normalizeStatus(status)) {
      case 'pending':
        return 'Pending';
      case 'accepted':
        return 'Accepted';
      case 'arrived':
        return 'Arrived';
      case 'inprogress':
        return 'InProgress';
      case 'completed':
        return 'Completed';
      case 'scheduled':
      case 'schedualed':
        return 'Scheduled';
      case 'cancelled':
      case 'canceled':
      case 'cancelledbydriver':
      case 'canceledbydriver':
      case 'cancelledbypassenger':
      case 'canceledbypassenger':
      case 'cancelledbyhotel':
      case 'canceledbyhotel':
        return 'Cancelled';
      case 'rejected':
        return 'Rejected';
      default:
        return status?.trim() || 'Unknown';
    }
  }

  private normalizeStatus(status: string | null | undefined): string {
    return status?.trim().toLowerCase().replace(/[^a-z0-9]+/g, '') ?? '';
  }

  private isPendingStatus(status: string | null | undefined): boolean {
    return status?.trim().toLowerCase() === 'pending';
  }

  private isScheduledStatus(status: string | null | undefined): boolean {
    const normalized = status?.trim().toLowerCase() ?? '';
    return normalized === 'scheduled' || normalized === 'schedualed';
  }
}
