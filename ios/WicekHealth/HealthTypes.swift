import HealthKit

enum HealthTypes {
    static let quantities: [HKQuantityTypeIdentifier] = [
        .bodyMassIndex, .bodyFatPercentage, .height, .bodyMass, .leanBodyMass, .waistCircumference,
        .bodyTemperature, .basalBodyTemperature, .appleSleepingWristTemperature,
        .stepCount, .distanceWalkingRunning, .distanceCycling, .distanceSwimming, .distanceWheelchair,
        .distanceDownhillSnowSports, .distanceRowing, .distancePaddleSports, .distanceCrossCountrySkiing,
        .distanceSkatingSports, .pushCount, .swimmingStrokeCount, .basalEnergyBurned, .activeEnergyBurned,
        .flightsClimbed, .appleExerciseTime, .appleMoveTime, .appleStandTime, .vo2Max, .physicalEffort,
        .timeInDaylight, .workoutEffortScore, .estimatedWorkoutEffortScore,
        .cyclingPower, .cyclingSpeed, .cyclingCadence, .cyclingFunctionalThresholdPower,
        .runningPower, .runningSpeed, .runningStrideLength, .runningVerticalOscillation,
        .runningGroundContactTime, .rowingSpeed, .paddleSportsSpeed, .crossCountrySkiingSpeed,
        .walkingSpeed, .walkingStepLength, .walkingAsymmetryPercentage, .walkingDoubleSupportPercentage,
        .stairAscentSpeed, .stairDescentSpeed, .sixMinuteWalkTestDistance, .appleWalkingSteadiness,
        .heartRate, .restingHeartRate, .walkingHeartRateAverage, .heartRateVariabilitySDNN,
        .heartRateRecoveryOneMinute, .atrialFibrillationBurden, .oxygenSaturation, .respiratoryRate,
        .appleSleepingBreathingDisturbances, .bloodPressureSystolic, .bloodPressureDiastolic,
        .bloodGlucose, .peripheralPerfusionIndex, .electrodermalActivity, .forcedVitalCapacity,
        .forcedExpiratoryVolume1, .peakExpiratoryFlowRate, .inhalerUsage, .insulinDelivery,
        .numberOfTimesFallen, .bloodAlcoholContent, .numberOfAlcoholicBeverages, .uvExposure,
        .environmentalAudioExposure, .headphoneAudioExposure, .environmentalSoundReduction,
        .underwaterDepth, .waterTemperature,
        .dietaryEnergyConsumed, .dietaryProtein, .dietaryCarbohydrates, .dietaryFiber, .dietarySugar,
        .dietaryFatTotal, .dietaryFatSaturated, .dietaryFatMonounsaturated, .dietaryFatPolyunsaturated,
        .dietaryCholesterol, .dietarySodium, .dietaryPotassium, .dietaryCalcium, .dietaryIron,
        .dietaryMagnesium, .dietaryZinc, .dietaryPhosphorus, .dietaryIodine, .dietarySelenium,
        .dietaryCopper, .dietaryManganese, .dietaryChromium, .dietaryMolybdenum, .dietaryChloride,
        .dietaryVitaminA, .dietaryVitaminB6, .dietaryVitaminB12, .dietaryVitaminC, .dietaryVitaminD,
        .dietaryVitaminE, .dietaryVitaminK, .dietaryThiamin, .dietaryRiboflavin, .dietaryNiacin,
        .dietaryFolate, .dietaryBiotin, .dietaryPantothenicAcid, .dietaryCaffeine, .dietaryWater,
    ]

    static let categories: [HKCategoryTypeIdentifier] = [
        .sleepAnalysis, .sleepApneaEvent, .appleStandHour, .mindfulSession,
        .highHeartRateEvent, .lowHeartRateEvent, .irregularHeartRhythmEvent, .lowCardioFitnessEvent,
        .appleWalkingSteadinessEvent, .environmentalAudioExposureEvent, .headphoneAudioExposureEvent,
        .handwashingEvent, .toothbrushingEvent,
        .menstrualFlow, .intermenstrualBleeding, .ovulationTestResult, .cervicalMucusQuality,
        .sexualActivity, .pregnancy, .lactation, .contraceptive,
        .abdominalCramps, .acne, .appetiteChanges, .bladderIncontinence, .bloating, .breastPain,
        .chestTightnessOrPain, .chills, .constipation, .coughing, .diarrhea, .dizziness, .drySkin,
        .fainting, .fatigue, .fever, .generalizedBodyAche, .hairLoss, .headache, .heartburn,
        .hotFlashes, .lossOfSmell, .lossOfTaste, .lowerBackPain, .memoryLapse, .moodChanges,
        .nausea, .nightSweats, .pelvicPain, .rapidPoundingOrFlutteringHeartbeat, .runnyNose,
        .shortnessOfBreath, .sinusCongestion, .skippedHeartbeat, .sleepChanges, .soreThroat,
        .vaginalDryness, .vomiting, .wheezing,
    ]

    static let backgroundTriggers: [HKSampleType] = [
        HKQuantityType(.stepCount), HKQuantityType(.heartRate),
        HKCategoryType(.sleepAnalysis), HKWorkoutType.workoutType(),
    ]

    static var readTypes: Set<HKObjectType> {
        var types = Set<HKObjectType>()
        quantities.forEach { types.insert(HKQuantityType($0)) }
        categories.forEach { types.insert(HKCategoryType($0)) }
        types.insert(HKWorkoutType.workoutType())
        types.insert(HKCharacteristicType(.dateOfBirth))
        types.insert(HKCharacteristicType(.biologicalSex))
        return types
    }

    static func name(of identifier: String) -> String {
        let trimmed = identifier
            .replacingOccurrences(of: "HKQuantityTypeIdentifier", with: "")
            .replacingOccurrences(of: "HKCategoryTypeIdentifier", with: "")
        return trimmed.prefix(1).lowercased() + trimmed.dropFirst()
    }

    static func activityName(_ activity: HKWorkoutActivityType) -> String {
        switch activity {
        case .running: "running"
        case .walking: "walking"
        case .hiking: "hiking"
        case .cycling: "cycling"
        case .swimming: "swimming"
        case .rowing: "rowing"
        case .elliptical: "elliptical"
        case .yoga: "yoga"
        case .pilates: "pilates"
        case .functionalStrengthTraining: "functionalStrengthTraining"
        case .traditionalStrengthTraining: "traditionalStrengthTraining"
        case .highIntensityIntervalTraining: "highIntensityIntervalTraining"
        case .coreTraining: "coreTraining"
        case .crossTraining: "crossTraining"
        case .stairClimbing: "stairClimbing"
        case .dance: "dance"
        case .climbing: "climbing"
        case .tennis: "tennis"
        case .soccer: "soccer"
        case .snowboarding: "snowboarding"
        case .downhillSkiing: "downhillSkiing"
        case .mindAndBody: "mindAndBody"
        case .cooldown: "cooldown"
        default: "activityType\(activity.rawValue)"
        }
    }
}
