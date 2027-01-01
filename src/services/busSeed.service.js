/* eslint-disable class-methods-use-this */
const BusOperator = require('../models/BusOperator');
const BusVehicle = require('../models/BusVehicle');
const BusRoute = require('../models/BusRoute');
const BusTrip = require('../models/BusTrip');
const { buildSleeper2x1Layout, buildSeater2x2Layout } = require('../utils/busLayout');

function formatDateYMD(dateObj) {
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

class BusSeedService {
  /**
   * Idempotently seeds realistic Indian bus operators, buses, routes, and upcoming 3-day trips.
   */
  async seedSampleBusData() {
    // 1. Operators
    const operatorsData = [
      {
        code: 'VRL_TRAVELS',
        name: 'VRL Travels',
        contactPhone: '+91-80-2222-3344',
        contactEmail: 'support@vrlbus.example.com',
        rating: 4.5,
        totalReviews: 1840,
      },
      {
        code: 'ORANGE_TOURS',
        name: 'Orange Tours & Travels',
        contactPhone: '+91-40-2323-4455',
        contactEmail: 'care@orangetours.example.com',
        rating: 4.6,
        totalReviews: 2450,
      },
      {
        code: 'ZINGBUS_PRIME',
        name: 'Zingbus Prime',
        contactPhone: '+91-11-4455-6677',
        contactEmail: 'help@zingbus.example.com',
        rating: 4.7,
        totalReviews: 3120,
      },
      {
        code: 'TGSRTC',
        name: 'TGSRTC',
        contactPhone: '+91-40-2345-0033',
        contactEmail: 'support@tgsrtc.example.com',
        rating: 4.2,
        totalReviews: 306503,
      },
      {
        code: 'INTRCITY_SMARTBUS',
        name: 'IntrCity SmartBus',
        contactPhone: '+91-80-4719-2020',
        contactEmail: 'care@intrcity.example.com',
        rating: 4.6,
        totalReviews: 12450,
      },
      {
        code: 'FLIXBUS',
        name: 'FlixBus',
        contactPhone: '+91-80-6111-4400',
        contactEmail: 'help@flixbus.example.com',
        rating: 4.2,
        totalReviews: 8920,
      },
      {
        code: 'JABBAR_TRAVELS',
        name: 'Jabbar Travels',
        contactPhone: '+91-80-2287-4455',
        contactEmail: 'bookings@jabbartravels.example.com',
        rating: 4.5,
        totalReviews: 6410,
      },
    ];

    const operatorDocs = await Promise.all(
      operatorsData.map((op) => BusOperator.findOneAndUpdate(
        { code: op.code },
        { $setOnInsert: op },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )),
    );
    const operators = Object.fromEntries(operatorDocs.map((d) => [d.code, d]));

    // 2. Vehicles
    const sleeperLayout = buildSleeper2x1Layout();
    const seaterLayout = buildSeater2x2Layout();

    const vehiclesData = [
      {
        operatorId: operators.VRL_TRAVELS._id,
        registrationNo: 'KA01AB4589',
        busName: 'VRL Bharat Benz AC Sleeper',
        busType: 'AC_SLEEPER',
        isAc: true,
        totalSeats: sleeperLayout.length,
        decks: ['LOWER', 'UPPER'],
        seatLayout: sleeperLayout,
        amenities: ['AC', 'WIFI', 'CHARGING', 'BLANKET', 'WATER_BOTTLE', 'GPS'],
      },
      {
        operatorId: operators.ORANGE_TOURS._id,
        registrationNo: 'KA05MN9921',
        busName: 'Orange Volvo 9600 Multi-Axle',
        busType: 'VOLVO_MULTI_AXLE',
        isAc: true,
        totalSeats: seaterLayout.length,
        decks: ['LOWER'],
        seatLayout: seaterLayout,
        amenities: ['AC', 'CHARGING', 'READING_LIGHT', 'GPS', 'LIVE_TRACKING'],
      },
      {
        operatorId: operators.ZINGBUS_PRIME._id,
        registrationNo: 'DL1PC7712',
        busName: 'Zingbus Electric Luxury Sleeper',
        busType: 'AC_SLEEPER',
        isAc: true,
        totalSeats: sleeperLayout.length,
        decks: ['LOWER', 'UPPER'],
        seatLayout: sleeperLayout,
        amenities: ['AC', 'WIFI', 'CHARGING', 'GPS', 'LOUNGE_ACCESS'],
      },
      {
        operatorId: operators.TGSRTC._id,
        registrationNo: 'TS09UB1297',
        busName: 'TGSRTC - 1297 Lahari AC Seater/Sleeper (2 + 1)',
        busType: 'AC_SLEEPER',
        isAc: true,
        totalSeats: sleeperLayout.length,
        decks: ['LOWER', 'UPPER'],
        seatLayout: sleeperLayout,
        amenities: ['AC', 'CHARGING', 'GPS', 'WOMEN_SAFE_BOARDING'],
      },
      {
        operatorId: operators.TGSRTC._id,
        registrationNo: 'TS09UB4493',
        busName: 'TGSRTC - 4493 Super Luxury NON-AC Seater (2 + 2)',
        busType: 'NON_AC_SEATER',
        isAc: false,
        totalSeats: seaterLayout.length,
        decks: ['LOWER'],
        seatLayout: seaterLayout,
        amenities: ['GPS', 'WOMEN_SAFE_BOARDING'],
      },
      {
        operatorId: operators.INTRCITY_SMARTBUS._id,
        registrationNo: 'TS08IC7721',
        busName: 'IntrCity SmartBus Volvo 9600 AC Sleeper',
        busType: 'AC_SLEEPER',
        isAc: true,
        totalSeats: sleeperLayout.length,
        decks: ['LOWER', 'UPPER'],
        seatLayout: sleeperLayout,
        amenities: ['AC', 'WIFI', 'CHARGING', 'BLANKET', 'WASHROOM', 'GPS'],
      },
      {
        operatorId: operators.FLIXBUS._id,
        registrationNo: 'KA01FLX901',
        busName: 'FlixBus Express AC Semi-Sleeper',
        busType: 'AC_SEMI_SLEEPER',
        isAc: true,
        totalSeats: seaterLayout.length,
        decks: ['LOWER'],
        seatLayout: seaterLayout,
        amenities: ['AC', 'WIFI', 'CHARGING', 'GPS', 'LIVE_TRACKING'],
      },
      {
        operatorId: operators.JABBAR_TRAVELS._id,
        registrationNo: 'KA01JB5170',
        busName: 'Jabbar Bharat Benz AC Sleeper',
        busType: 'AC_SLEEPER',
        isAc: true,
        totalSeats: sleeperLayout.length,
        decks: ['LOWER', 'UPPER'],
        seatLayout: sleeperLayout,
        amenities: ['AC', 'CHARGING', 'READING_LIGHT', 'BLANKET', 'GPS'],
      },
    ];

    const vehicleDocs = await Promise.all(
      vehiclesData.map((bus) => BusVehicle.findOneAndUpdate(
        { registrationNo: bus.registrationNo },
        { $setOnInsert: bus },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )),
    );
    const vehicles = Object.fromEntries(vehicleDocs.map((d) => [d.registrationNo, d]));

    // 3. Routes (Multi-stop routes supporting partial segment bookings)
    const routesData = [
      {
        routeCode: 'BLR-PUN-EXP',
        originCity: 'Bengaluru',
        originCode: 'BLR',
        destinationCity: 'Pune',
        destinationCode: 'PUN',
        totalDistanceKm: 840,
        estimatedDurationMinutes: 840, // 14h
        stops: [
          {
            stopIdx: 0,
            city: 'Bengaluru',
            cityCode: 'BLR',
            distanceKm: 0,
            arrivalOffsetMinutes: 0,
            departureOffsetMinutes: 0,
            fareFromOrigin: 0,
            boardingPoints: [
              {
                pointId: 'BLR_MAJ', name: 'Majestic Bus Stand', landmark: 'Near Kempegowda Metro', offsetMinutes: 0,
              },
              {
                pointId: 'BLR_YPR', name: 'Yeshwantpur Circle', landmark: 'Metro Pillar 42', offsetMinutes: 25,
              },
            ],
            droppingPoints: [],
          },
          {
            stopIdx: 1,
            city: 'Tumkur',
            cityCode: 'TMK',
            distanceKm: 70,
            arrivalOffsetMinutes: 90,
            departureOffsetMinutes: 95,
            fareFromOrigin: 300,
            boardingPoints: [
              {
                pointId: 'TMK_BYP', name: 'Tumkur Bypass Toll', landmark: 'NH-48 Highway', offsetMinutes: 95,
              },
            ],
            droppingPoints: [
              {
                pointId: 'TMK_DROP', name: 'Tumkur Bypass Toll', landmark: 'NH-48 Highway', offsetMinutes: 90,
              },
            ],
          },
          {
            stopIdx: 2,
            city: 'Hubli',
            cityCode: 'HBX',
            distanceKm: 410,
            arrivalOffsetMinutes: 420,
            departureOffsetMinutes: 435,
            fareFromOrigin: 900,
            boardingPoints: [
              {
                pointId: 'HBX_OLD', name: 'Hubli Gokul Road', landmark: 'Opposite Urban Oasis Mall', offsetMinutes: 435,
              },
            ],
            droppingPoints: [
              {
                pointId: 'HBX_DROP', name: 'Hubli Gokul Road', landmark: 'Opposite Urban Oasis Mall', offsetMinutes: 420,
              },
            ],
          },
          {
            stopIdx: 3,
            city: 'Belgaum',
            cityCode: 'IXG',
            distanceKm: 505,
            arrivalOffsetMinutes: 540,
            departureOffsetMinutes: 550,
            fareFromOrigin: 1150,
            boardingPoints: [
              {
                pointId: 'IXG_CBT', name: 'Belgaum Central Stand', landmark: 'Gate 2', offsetMinutes: 550,
              },
            ],
            droppingPoints: [
              {
                pointId: 'IXG_DROP', name: 'Belgaum Central Stand', landmark: 'Gate 2', offsetMinutes: 540,
              },
            ],
          },
          {
            stopIdx: 4,
            city: 'Pune',
            cityCode: 'PUN',
            distanceKm: 840,
            arrivalOffsetMinutes: 840,
            departureOffsetMinutes: 840,
            fareFromOrigin: 1600,
            boardingPoints: [],
            droppingPoints: [
              {
                pointId: 'PUN_KAT', name: 'Katraj Bypass', landmark: 'Wonder City Gate', offsetMinutes: 810,
              },
              {
                pointId: 'PUN_SWG', name: 'Swargate Bus Terminal', landmark: 'Platform 5', offsetMinutes: 840,
              },
            ],
          },
        ],
      },
      {
        routeCode: 'DEL-MNL-HIM',
        originCity: 'Delhi',
        originCode: 'DEL',
        destinationCity: 'Manali',
        destinationCode: 'MNL',
        totalDistanceKm: 540,
        estimatedDurationMinutes: 720, // 12h
        stops: [
          {
            stopIdx: 0,
            city: 'Delhi',
            cityCode: 'DEL',
            distanceKm: 0,
            arrivalOffsetMinutes: 0,
            departureOffsetMinutes: 0,
            fareFromOrigin: 0,
            boardingPoints: [
              {
                pointId: 'DEL_KASH', name: 'Kashmere Gate ISBT', landmark: 'Gate 4', offsetMinutes: 0,
              },
              {
                pointId: 'DEL_MAJNU', name: 'Majnu Ka Tilla', landmark: 'Tibetan Market', offsetMinutes: 20,
              },
            ],
            droppingPoints: [],
          },
          {
            stopIdx: 1,
            city: 'Chandigarh',
            cityCode: 'IXC',
            distanceKm: 245,
            arrivalOffsetMinutes: 270,
            departureOffsetMinutes: 285,
            fareFromOrigin: 750,
            boardingPoints: [
              {
                pointId: 'IXC_43', name: 'Sector 43 ISBT', landmark: 'Counter 12', offsetMinutes: 285,
              },
            ],
            droppingPoints: [
              {
                pointId: 'IXC_DROP', name: 'Sector 43 ISBT', landmark: 'Counter 12', offsetMinutes: 270,
              },
            ],
          },
          {
            stopIdx: 2,
            city: 'Manali',
            cityCode: 'MNL',
            distanceKm: 540,
            arrivalOffsetMinutes: 720,
            departureOffsetMinutes: 720,
            fareFromOrigin: 1500,
            boardingPoints: [],
            droppingPoints: [
              {
                pointId: 'MNL_PRI', name: 'Manali Private Bus Stand', landmark: 'Mall Road Entry', offsetMinutes: 720,
              },
            ],
          },
        ],
      },
      {
        routeCode: 'HYD-BLR-NH44',
        originCity: 'Hyderabad',
        originCode: 'HYD',
        destinationCity: 'Bengaluru',
        destinationCode: 'BLR',
        totalDistanceKm: 575,
        estimatedDurationMinutes: 675, // 11h 15m
        stops: [
          {
            stopIdx: 0,
            city: 'Hyderabad',
            cityCode: 'HYD',
            distanceKm: 0,
            arrivalOffsetMinutes: 0,
            departureOffsetMinutes: 0,
            fareFromOrigin: 0,
            boardingPoints: [
              {
                pointId: 'HYD_SEC', name: 'Secunderabad', landmark: 'Secunderabad Railway Station', offsetMinutes: 0,
              },
              {
                pointId: 'HYD_PUN', name: 'Punjagutta', landmark: 'Punjagutta Metro Station', offsetMinutes: 25,
              },
              {
                pointId: 'HYD_RAI', name: 'Raidurg - Metro Pickup', landmark: 'Raidurg Metro Gate', offsetMinutes: 45,
              },
              {
                pointId: 'HYD_SHAM', name: 'Shamshabad', landmark: 'Shamshabad Airport Highway', offsetMinutes: 65,
              },
            ],
            droppingPoints: [],
          },
          {
            stopIdx: 1,
            city: 'Kurnool',
            cityCode: 'KJB',
            distanceKm: 215,
            arrivalOffsetMinutes: 240,
            departureOffsetMinutes: 250,
            fareFromOrigin: 550,
            boardingPoints: [
              {
                pointId: 'KJB_BYP', name: 'Kurnool Bypass', landmark: 'NH-44 Toll Plaza', offsetMinutes: 250,
              },
            ],
            droppingPoints: [
              {
                pointId: 'KJB_DROP', name: 'Kurnool Bypass', landmark: 'NH-44 Toll Plaza', offsetMinutes: 240,
              },
            ],
          },
          {
            stopIdx: 2,
            city: 'Anantapur',
            cityCode: 'ATP',
            distanceKm: 360,
            arrivalOffsetMinutes: 410,
            departureOffsetMinutes: 420,
            fareFromOrigin: 850,
            boardingPoints: [
              {
                pointId: 'ATP_BYP', name: 'Anantapur Bypass', landmark: 'Tapovanam Circle', offsetMinutes: 420,
              },
            ],
            droppingPoints: [
              {
                pointId: 'ATP_DROP', name: 'Anantapur Bypass', landmark: 'Tapovanam Circle', offsetMinutes: 410,
              },
            ],
          },
          {
            stopIdx: 3,
            city: 'Bengaluru',
            cityCode: 'BLR',
            distanceKm: 575,
            arrivalOffsetMinutes: 675,
            departureOffsetMinutes: 675,
            fareFromOrigin: 1260,
            boardingPoints: [],
            droppingPoints: [
              {
                pointId: 'BLR_YEL', name: 'Yelahanka', landmark: 'Near Yelahanka Bus Stop', offsetMinutes: 635,
              },
              {
                pointId: 'BLR_HEB', name: 'Hebbal', landmark: 'Hebbal Flyover', offsetMinutes: 650,
              },
              {
                pointId: 'BLR_YPR', name: 'Yeswanthpur', landmark: 'Yeswanthpur Metro', offsetMinutes: 660,
              },
              {
                pointId: 'BLR_SILK', name: 'Silk Board', landmark: 'Silk Board Junction', offsetMinutes: 675,
              },
            ],
          },
        ],
      },
    ];

    const routeDocs = await Promise.all(
      routesData.map((r) => BusRoute.findOneAndUpdate(
        { routeCode: r.routeCode },
        { $setOnInsert: r },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )),
    );
    const routes = Object.fromEntries(routeDocs.map((d) => [d.routeCode, d]));

    // 4. Schedule upcoming trips for next 3 days
    const tripPayloads = [];
    for (let dayOffset = 0; dayOffset < 3; dayOffset += 1) {
      const baseDay = new Date();
      baseDay.setDate(baseDay.getDate() + dayOffset);
      const ymd = formatDateYMD(baseDay);

      const tripTemplates = [
        {
          tripCode: `BLR-PUN-VRL-${ymd}`,
          operatorId: operators.VRL_TRAVELS._id,
          busId: vehicles.KA01AB4589._id,
          routeId: routes['BLR-PUN-EXP']._id,
          travelDate: ymd,
          depHour: 20,
          depMin: 30,
          durationMins: 840,
          baseFare: 1600,
        },
        {
          tripCode: `BLR-PUN-ORG-${ymd}`,
          operatorId: operators.ORANGE_TOURS._id,
          busId: vehicles.KA05MN9921._id,
          routeId: routes['BLR-PUN-EXP']._id,
          travelDate: ymd,
          depHour: 21,
          depMin: 45,
          durationMins: 840,
          baseFare: 1350,
        },
        {
          tripCode: `DEL-MNL-ZING-${ymd}`,
          operatorId: operators.ZINGBUS_PRIME._id,
          busId: vehicles.DL1PC7712._id,
          routeId: routes['DEL-MNL-HIM']._id,
          travelDate: ymd,
          depHour: 21,
          depMin: 0,
          durationMins: 720,
          baseFare: 1500,
        },
        {
          tripCode: `HYD-BLR-TGSRTC-1297-${ymd}`,
          operatorId: operators.TGSRTC._id,
          busId: vehicles.TS09UB1297._id,
          routeId: routes['HYD-BLR-NH44']._id,
          travelDate: ymd,
          depHour: 6,
          depMin: 0,
          durationMins: 675,
          baseFare: 1260,
        },
        {
          tripCode: `HYD-BLR-TGSRTC-4493-${ymd}`,
          operatorId: operators.TGSRTC._id,
          busId: vehicles.TS09UB4493._id,
          routeId: routes['HYD-BLR-NH44']._id,
          travelDate: ymd,
          depHour: 7,
          depMin: 0,
          durationMins: 770,
          baseFare: 982,
        },
        {
          tripCode: `HYD-BLR-INTRCITY-${ymd}`,
          operatorId: operators.INTRCITY_SMARTBUS._id,
          busId: vehicles.TS08IC7721._id,
          routeId: routes['HYD-BLR-NH44']._id,
          travelDate: ymd,
          depHour: 21,
          depMin: 15,
          durationMins: 645,
          baseFare: 1499,
        },
        {
          tripCode: `HYD-BLR-FLIX-${ymd}`,
          operatorId: operators.FLIXBUS._id,
          busId: vehicles.KA01FLX901._id,
          routeId: routes['HYD-BLR-NH44']._id,
          travelDate: ymd,
          depHour: 22,
          depMin: 0,
          durationMins: 660,
          baseFare: 1149,
        },
        {
          tripCode: `HYD-BLR-JABBAR-${ymd}`,
          operatorId: operators.JABBAR_TRAVELS._id,
          busId: vehicles.KA01JB5170._id,
          routeId: routes['HYD-BLR-NH44']._id,
          travelDate: ymd,
          depHour: 22,
          depMin: 30,
          durationMins: 630,
          baseFare: 1380,
        },
      ];

      tripTemplates.forEach((t) => {
        const hh = String(t.depHour).padStart(2, '0');
        const mm = String(t.depMin).padStart(2, '0');
        const dep = new Date(`${ymd}T${hh}:${mm}:00+05:30`);
        const arr = new Date(dep.getTime() + t.durationMins * 60 * 1000);
        tripPayloads.push({
          ...t,
          dep,
          arr,
        });
      });
    }

    const createdTrips = await Promise.all(
      tripPayloads.map((t) => BusTrip.findOneAndUpdate(
        { tripCode: t.tripCode },
        {
          $setOnInsert: {
            tripCode: t.tripCode,
            operatorId: t.operatorId,
            busId: t.busId,
            routeId: t.routeId,
            travelDate: t.travelDate,
            departureTime: t.dep,
            arrivalTime: t.arr,
            baseFare: t.baseFare,
            taxPercent: 5,
            convenienceFee: 25,
            status: 'SCHEDULED',
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      )),
    );

    return {
      operators: Object.keys(operators).length,
      vehicles: Object.keys(vehicles).length,
      routes: Object.keys(routes).length,
      trips: createdTrips.length,
    };
  }
}

module.exports = new BusSeedService();
