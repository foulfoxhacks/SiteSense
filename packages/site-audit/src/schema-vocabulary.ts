/**
 * A built-in subset of the schema.org type hierarchy: the types sites commonly publish, plus their
 * parents (about 850, written from the schema.org hierarchy). It may lag new schema.org releases, so a type missing from it
 * is reported as "not in SiteSense's list", never as "does not exist".
 *
 * Format: one line per parent, "Parent: Child Child ...". A type may appear under several parents.
 */
const HIERARCHY = `
Thing: Action BioChemEntity CreativeWork Event Intangible MedicalEntity Organization Person Place Product Taxon
BioChemEntity: ChemicalSubstance Gene MolecularEntity Protein
CreativeWork: AmpStory ArchiveComponent Article Atlas Blog Book Certification Chapter Claim Clip Code Collection ComicStory Comment Conversation Course CreativeWorkSeason CreativeWorkSeries DataCatalog Dataset DefinedTermSet Diet DigitalDocument Drawing EducationalOccupationalCredential Episode ExercisePlan Game Guide HowTo HowToDirection HowToSection HowToStep HowToTip HyperToc HyperTocEntry LearningResource Legislation Manuscript Map MathSolver MediaObject MediaReviewItem Menu MenuSection Message Movie MusicComposition MusicPlaylist MusicRecording Painting Photograph Play Poster PublicationIssue PublicationVolume Quotation Review Recipe Sculpture Season SheetMusic ShortStory SoftwareApplication SoftwareSourceCode SpecialAnnouncement Statement TVSeason TVSeries Thesis VisualArtwork WebContent WebPage WebPageElement WebSite
Article: AdvertiserContentArticle NewsArticle Report SatiricalArticle ScholarlyArticle SocialMediaPosting TechArticle
NewsArticle: AnalysisNewsArticle AskPublicNewsArticle BackgroundNewsArticle OpinionNewsArticle ReportageNewsArticle ReviewNewsArticle
ScholarlyArticle: MedicalScholarlyArticle
SocialMediaPosting: BlogPosting DiscussionForumPosting
BlogPosting: LiveBlogPosting
TechArticle: APIReference
Book: Audiobook
Clip: MovieClip RadioClip TVClip VideoGameClip
Comment: Answer CorrectionComment Question
Collection: ProductCollection
CreativeWorkSeason: PodcastSeason RadioSeason TVSeason
CreativeWorkSeries: BookSeries MovieSeries Periodical PodcastSeries RadioSeries TVSeries VideoGameSeries
DefinedTermSet: CategoryCodeSet
DigitalDocument: NoteDigitalDocument PresentationDigitalDocument SpreadsheetDigitalDocument TextDigitalDocument
Episode: PodcastEpisode RadioEpisode TVEpisode
Game: VideoGame
LearningResource: Quiz Syllabus
MediaObject: 3DModel AudioObject DataDownload ImageObject LegislationObject MusicVideoObject TextObject VideoObject
AudioObject: AudioObjectSnapshot
ImageObject: Barcode ImageObjectSnapshot
VideoObject: VideoObjectSnapshot
Message: EmailMessage
MusicPlaylist: MusicAlbum MusicRelease
Review: ClaimReview CriticReview EmployerReview MediaReview Recommendation UserReview
SoftwareApplication: MobileApplication VideoGame WebApplication
WebContent: HealthTopicContent
WebPage: AboutPage CheckoutPage CollectionPage ContactPage FAQPage ItemPage MedicalWebPage ProfilePage QAPage RealEstateListing SearchResultsPage
CollectionPage: MediaGallery
MediaGallery: ImageGallery VideoGallery
WebPageElement: SiteNavigationElement Table WPAdBlock WPFooter WPHeader WPSideBar
Event: BusinessEvent ChildrensEvent ComedyEvent CourseInstance DanceEvent DeliveryEvent EducationEvent EventSeries ExhibitionEvent Festival FoodEvent Hackathon LiteraryEvent MusicEvent PublicationEvent SaleEvent ScreeningEvent SocialEvent SportsEvent TheaterEvent UserInteraction VisualArtsEvent
PublicationEvent: BroadcastEvent OnDemandEvent
Intangible: ActionAccessSpecification AlignmentObject Audience BedDetails Brand BroadcastChannel BroadcastFrequencySpecification Class ComputerLanguage ConstraintNode DataFeedItem DefinedTerm Demand DigitalDocumentPermission EducationalOccupationalProgram EnergyConsumptionDetails EntryPoint Enumeration FloorPlan GameServer GeospatialGeometry Grant HealthInsurancePlan HealthPlanCostSharingSpecification HealthPlanFormulary HealthPlanNetwork Invoice ItemList JobPosting Language ListItem MediaSubscription MemberProgram MemberProgramTier MenuItem MerchantReturnPolicy MerchantReturnPolicySeasonalOverride Observation Occupation OccupationalExperienceRequirements Offer Order OrderItem ParcelDelivery Permit ProgramMembership Property PropertyValueSpecification Quantity Rating Reservation Role Schedule Seat Series Service ServiceChannel ShippingConditions ShippingRateSettings ShippingService SpeakableSpecification StatisticalPopulation StatisticalVariable StructuredValue Ticket Trip VirtualLocation
Audience: BusinessAudience EducationalAudience MedicalAudience PeopleAudience Researcher
PeopleAudience: ParentAudience
DefinedTerm: CategoryCode
CategoryCode: MedicalCode
Enumeration: BoardingPolicyType BookFormatType BusinessEntityType BusinessFunction CarUsageType ContactPointOption DayOfWeek DeliveryMethod DigitalDocumentPermissionType EventAttendanceModeEnumeration GamePlayMode GenderType ItemAvailability ItemListOrderType MapCategoryType MediaManipulationRatingEnumeration MerchantReturnEnumeration MusicAlbumProductionType MusicAlbumReleaseType MusicReleaseFormatType OfferItemCondition PaymentMethod PhysicalActivityCategory QualitativeValue RefundTypeEnumeration RestrictedDiet ReturnFeesEnumeration ReturnMethodEnumeration StatusEnumeration WarrantyScope
StatusEnumeration: ActionStatusType EventStatusType GameServerStatus LegalForceStatus OrderStatus PaymentStatusType ReservationStatusType
PaymentMethod: PaymentCard
PaymentCard: CreditCard
Grant: MonetaryGrant
ItemList: BreadcrumbList HowToSection OfferCatalog
ListItem: HowToItem HowToStep HowToDirection HowToTip
HowToItem: HowToSupply HowToTool
Offer: AggregateOffer OfferForLease OfferForPurchase
Permit: GovernmentPermit
ProgramMembership: MemberProgramTier
Quantity: Distance Duration Energy Mass
Rating: AggregateRating EndorsementRating
AggregateRating: EmployerAggregateRating
Reservation: BoatReservation BusReservation EventReservation FlightReservation FoodEstablishmentReservation LodgingReservation RentalCarReservation ReservationPackage TaxiReservation TrainReservation
Role: LinkRole OrganizationRole PerformanceRole
OrganizationRole: EmployeeRole
Service: BroadcastService CableOrSatelliteService FinancialProduct FoodService GovernmentService Taxi TaxiService WebAPI
FinancialProduct: BankAccount CurrencyConversionService InvestmentOrDeposit LoanOrCredit PaymentCard PaymentService
StructuredValue: CDCPMDRecord ContactPoint DatedMoneySpecification DefinedRegion DeliveryTimeSettings EngineSpecification ExchangeRateSpecification GeoCircle GeoCoordinates GeoShape InteractionCounter MonetaryAmount MonetaryAmountDistribution NutritionInformation OfferShippingDetails OpeningHoursSpecification OwnershipInfo PostalAddress PriceSpecification PropertyValue QuantitativeValue QuantitativeValueDistribution RepaymentSpecification ShippingDeliveryTime TypeAndQuantityNode WarrantyPromise
ContactPoint: PostalAddress
GeoShape: GeoCircle
PriceSpecification: CompoundPriceSpecification DeliveryChargeSpecification PaymentChargeSpecification UnitPriceSpecification
PropertyValue: LocationFeatureSpecification
QuantitativeValueDistribution: MonetaryAmountDistribution
Trip: BoatTrip BusTrip Flight TouristTrip TrainTrip
Organization: Airline Consortium Cooperative Corporation EducationalOrganization FundingScheme GovernmentOrganization LibrarySystem LocalBusiness MedicalOrganization NGO NewsMediaOrganization OnlineBusiness PerformingGroup PoliticalParty Project ResearchOrganization SearchRescueOrganization SportsOrganization WorkersUnion
EducationalOrganization: CollegeOrUniversity ElementarySchool HighSchool MiddleSchool Preschool School
MedicalOrganization: Dentist DiagnosticLab Hospital MedicalClinic Pharmacy Physician VeterinaryCare
OnlineBusiness: OnlineStore
PerformingGroup: DanceGroup MusicGroup TheaterGroup
Project: FundingAgency ResearchProject
SportsOrganization: SportsTeam
LocalBusiness: AnimalShelter ArchiveOrganization AutomotiveBusiness ChildCare Dentist DryCleaningOrLaundry EmergencyService EmploymentAgency EntertainmentBusiness FinancialService FoodEstablishment GovernmentOffice HealthAndBeautyBusiness HomeAndConstructionBusiness InternetCafe LegalService Library LodgingBusiness MedicalBusiness ProfessionalService RadioStation RealEstateAgent RecyclingCenter SelfStorage ShoppingCenter SportsActivityLocation Store TelevisionStation TouristInformationCenter TravelAgency
AutomotiveBusiness: AutoBodyShop AutoDealer AutoPartsStore AutoRental AutoRepair AutoWash GasStation MotorcycleDealer MotorcycleRepair
EmergencyService: FireStation Hospital PoliceStation
EntertainmentBusiness: AdultEntertainment AmusementPark ArtGallery Casino ComedyClub MovieTheater NightClub
FinancialService: AccountingService AutomatedTeller BankOrCreditUnion InsuranceAgency
FoodEstablishment: Bakery BarOrPub Brewery CafeOrCoffeeShop Distillery FastFoodRestaurant IceCreamShop Restaurant Winery
GovernmentOffice: PostOffice
HealthAndBeautyBusiness: BeautySalon DaySpa HairSalon HealthClub NailSalon TattooParlor
HomeAndConstructionBusiness: Electrician GeneralContractor HVACBusiness HousePainter Locksmith MovingCompany Plumber RoofingContractor
LegalService: Attorney Notary
LodgingBusiness: BedAndBreakfast Campground Hostel Hotel Motel Resort VacationRental
Resort: SkiResort
MedicalBusiness: CommunityHealth Dentist Dermatology DietNutrition Emergency Geriatric Gynecologic MedicalClinic Midwifery Nursing Obstetric Oncologic Optician Optometric Otolaryngologic Pediatric Pharmacy Physician Physiotherapy PlasticSurgery Podiatric PrimaryCare Psychiatric PublicHealth
SportsActivityLocation: BowlingAlley ExerciseGym GolfCourse HealthClub PublicSwimmingPool SkiResort SportsClub StadiumOrArena TennisComplex
Store: AutoPartsStore BikeStore BookStore ClothingStore ComputerStore ConvenienceStore DepartmentStore ElectronicsStore Florist FurnitureStore GardenStore GroceryStore HardwareStore HobbyShop HomeGoodsStore JewelryStore LiquorStore MensClothingStore MobilePhoneStore MovieRentalStore MusicStore OfficeEquipmentStore OutletStore PawnShop PetStore ShoeStore SportingGoodsStore TireShop ToyStore WholesaleStore
Person: Patient
Place: Accommodation AdministrativeArea CivicStructure Landform LandmarksOrHistoricalBuildings LocalBusiness Residence TouristAttraction TouristDestination
Accommodation: Apartment CampingPitch House Room Suite
House: SingleFamilyResidence
Room: HotelRoom MeetingRoom
AdministrativeArea: City Country SchoolDistrict State
CivicStructure: Airport Aquarium Beach BoatTerminal Bridge BusStation BusStop Campground Cemetery Crematorium EducationalOrganization EventVenue FireStation GovernmentBuilding Hospital MovieTheater Museum MusicVenue Park ParkingFacility PerformingArtsTheater PlaceOfWorship Playground PoliceStation PublicToilet RVPark StadiumOrArena SubwayStation TaxiStand TrainStation Zoo
GovernmentBuilding: CityHall Courthouse DefenceEstablishment Embassy LegislativeBuilding
PlaceOfWorship: BuddhistTemple Church HinduTemple Mosque Synagogue
Church: CatholicChurch
Landform: BodyOfWater Continent Mountain Volcano
BodyOfWater: Canal LakeBodyOfWater OceanBodyOfWater Pond Reservoir RiverBodyOfWater SeaBodyOfWater Waterfall
Residence: ApartmentComplex GatedResidenceCommunity
Product: DietarySupplement Drug IndividualProduct ProductCollection ProductGroup ProductModel SomeProducts Vehicle
Vehicle: BusOrCoach Car Motorcycle MotorizedBicycle
MedicalEntity: AnatomicalStructure AnatomicalSystem DrugClass DrugCost LifestyleModification MedicalCause MedicalCondition MedicalContraindication MedicalDevice MedicalGuideline MedicalIndication MedicalIntangible MedicalProcedure MedicalRiskEstimator MedicalRiskFactor MedicalStudy MedicalTest Substance SuperficialAnatomy
AnatomicalStructure: Bone BrainStructure Joint Ligament Muscle Nerve Vessel
Vessel: Artery LymphaticVessel Vein
MedicalCondition: InfectiousDisease MedicalSignOrSymptom
MedicalSignOrSymptom: MedicalSign MedicalSymptom
MedicalProcedure: DiagnosticProcedure PalliativeProcedure PhysicalExam SurgicalProcedure TherapeuticProcedure
TherapeuticProcedure: DietarySupplement Drug MedicalTherapy PsychologicalTreatment
MedicalTherapy: OccupationalTherapy PalliativeProcedure PhysicalTherapy RadiationTherapy RespiratoryTherapy
MedicalRiskEstimator: MedicalRiskCalculator MedicalRiskScore
MedicalStudy: MedicalObservationalStudy MedicalTrial
MedicalTest: BloodTest ImagingTest MedicalTestPanel PathologyTest
MedicalIntangible: DDxElement DoseSchedule DrugLegalStatus DrugStrength MedicalCode MedicalConditionStage
DoseSchedule: MaximumDoseSchedule RecommendedDoseSchedule ReportedDoseSchedule
Substance: DietarySupplement Drug
LifestyleModification: Diet PhysicalActivity
PhysicalActivity: ExercisePlan
Action: AchieveAction AssessAction ConsumeAction ControlAction CreateAction FindAction InteractAction MoveAction OrganizeAction PlayAction SearchAction SeekToAction SolveMathAction TradeAction TransferAction UpdateAction
AchieveAction: LoseAction TieAction WinAction
AssessAction: ChooseAction IgnoreAction ReactAction ReviewAction
ChooseAction: VoteAction
ReactAction: AgreeAction DisagreeAction DislikeAction EndorseAction LikeAction WantAction
ConsumeAction: DrinkAction EatAction InstallAction ListenAction PlayGameAction ReadAction UseAction ViewAction WatchAction
UseAction: WearAction
ControlAction: ActivateAction DeactivateAction ResumeAction SuspendAction
CreateAction: CookAction DrawAction FilmAction PaintAction PhotographAction WriteAction
FindAction: CheckAction DiscoverAction TrackAction
InteractAction: BefriendAction CommunicateAction FollowAction JoinAction LeaveAction MarryAction RegisterAction SubscribeAction UnRegisterAction
CommunicateAction: AskAction CheckInAction CheckOutAction CommentAction InformAction InviteAction ReplyAction ShareAction
InformAction: ConfirmAction RsvpAction
MoveAction: ArriveAction DepartAction TravelAction
OrganizeAction: AllocateAction ApplyAction BookmarkAction PlanAction
AllocateAction: AcceptAction AssignAction AuthorizeAction RejectAction
PlanAction: CancelAction ReserveAction ScheduleAction
PlayAction: ExerciseAction PerformAction
TradeAction: BuyAction DonateAction OrderAction PayAction PreOrderAction QuoteAction RentAction SellAction TipAction
TransferAction: BorrowAction DownloadAction GiveAction LendAction MoneyTransfer ReceiveAction ReturnAction SendAction TakeAction
UpdateAction: AddAction DeleteAction ReplaceAction
AddAction: InsertAction
InsertAction: AppendAction PrependAction
DataType: Boolean Date DateTime Number Text Time
Number: Float Integer
Text: CssSelectorType PronounceableText URL XPathType
`;

const parents = new Map<string, Set<string>>();
for (const line of HIERARCHY.trim().split("\n")) {
  const [parent, children] = line.split(":") as [string, string];
  if (!parents.has(parent)) parents.set(parent, new Set());
  for (const c of children.trim().split(/\s+/)) (parents.get(c) ?? parents.set(c, new Set()).get(c)!).add(parent);
}
if (!parents.has("DataType")) parents.set("DataType", new Set());

/** Every type in the built-in list. */
export const SCHEMA_TYPES: ReadonlySet<string> = new Set(parents.keys());

const byLower = new Map([...SCHEMA_TYPES].map((t) => [t.toLowerCase(), t]));

/** The correctly cased type when `t` differs from a known type only by letter case. */
export function caseFix(t: string): string | undefined {
  const k = byLower.get(t.toLowerCase());
  return k && k !== t ? k : undefined;
}

/** True when `t` is `ancestor` or one of its subtypes. */
export function isA(t: string, ancestor: string): boolean {
  if (t === ancestor) return true;
  const seen = new Set<string>();
  const stack = [...(parents.get(t) ?? [])];
  while (stack.length) {
    const p = stack.pop()!;
    if (p === ancestor) return true;
    if (seen.has(p)) continue;
    seen.add(p);
    stack.push(...(parents.get(p) ?? []));
  }
  return false;
}

/** The closest known type by edit distance (at most 2), for suggestions. */
export function nearestType(t: string): string | undefined {
  let best: string | undefined;
  let bestD = 3;
  for (const k of SCHEMA_TYPES) {
    if (Math.abs(k.length - t.length) >= bestD) continue;
    const d = editDistance(k.toLowerCase(), t.toLowerCase(), bestD);
    if (d < bestD) { bestD = d; best = k; }
  }
  return best;
}

function editDistance(a: string, b: string, cap: number): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]!);
    }
    if (rowMin >= cap) return cap;
    prev = cur;
  }
  return prev[b.length]!;
}
