import unittest
from unittest import mock

from fastapi import HTTPException

from app import main


class HealthTests(unittest.TestCase):
    def test_health_reports_loaded_dem_tiles(self):
        result = main.health()

        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["dem_data_dir"], str(main.DEM_DATA_DIR))
        self.assertGreaterEqual(result["dem_tile_count"], 1)
        self.assertGreaterEqual(result["dem_index_bucket_count"], 1)
        self.assertIn("dem_coverage_bounds", result)
        self.assertIn("srtm_57_06.img", result["tiles"])

    def test_resolve_dem_data_dir_supports_relative_env_path(self):
        with mock.patch.dict(main.os.environ, {"DEM_DATA_DIR": "custom-dem"}):
            self.assertEqual(main.resolve_dem_data_dir(), main.BASE_DIR / "custom-dem")

    def test_tile_index_finds_loaded_dem_for_chengdu_area(self):
        candidates = main.store.tile_index[(104, 30)]

        self.assertTrue(any(tile.path.name == "srtm_57_06.img" for tile in candidates))


class RouteMathTests(unittest.TestCase):
    def test_sample_route_includes_start_and_end(self):
        points = [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.01, lat=30.0)]

        samples = main.sample_route(points, 500)

        self.assertEqual(samples[0]["distance_m"], 0)
        self.assertAlmostEqual(samples[-1]["distance_m"], main.haversine_m(points[0], points[1]), places=6)
        self.assertGreaterEqual(len(samples), 3)

    def test_effective_sample_interval_honors_user_choice_for_long_routes(self):
        points = [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.1, lat=30.1)]

        interval = main.effective_route_sample_interval_m(points, 100, polyline_distance_m=910_400)

        self.assertEqual(interval, 100)

    def test_sample_route_rejects_overlarge_fine_sampling_payloads(self):
        points = [main.Point(lng=100.0, lat=10.0), main.Point(lng=100.0, lat=30.0)]

        with self.assertRaisesRegex(ValueError, "路线过长"):
            main.sample_route(points, 100)

    def test_summarize_profile_ignores_small_elevation_noise(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 100},
            {"distance_m": 100, "lng": 104.0, "lat": 30.0, "elevation_m": 102},
            {"distance_m": 200, "lng": 104.0, "lat": 30.0, "elevation_m": 107},
            {"distance_m": 300, "lng": 104.0, "lat": 30.0, "elevation_m": 103},
            {"distance_m": 400, "lng": 104.0, "lat": 30.0, "elevation_m": 95},
        ]

        summary = main.summarize_profile(samples)

        self.assertEqual(summary["total_ascent_m"], 5)
        self.assertEqual(summary["total_descent_m"], 12)
        self.assertEqual(summary["min_elevation_m"], 95)
        self.assertEqual(summary["max_elevation_m"], 107)

    def test_summarize_profile_counts_sustained_three_meter_rise_at_two_hundred_meter_spacing(self):
        samples = [
            {"distance_m": index * 200, "lng": 104.0, "lat": 30.0, "elevation_m": 100 + index * 3}
            for index in range(11)
        ]

        summary = main.summarize_profile(samples)

        self.assertEqual(summary["total_ascent_m"], 30)
        self.assertEqual(summary["total_descent_m"], 0)

    def test_summarize_profile_does_not_accumulate_across_missing_elevation_gap(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 1000},
            {"distance_m": 200, "lng": 104.0, "lat": 30.0, "elevation_m": None},
            {"distance_m": 400, "lng": 104.0, "lat": 30.0, "elevation_m": None},
            {"distance_m": 600, "lng": 104.0, "lat": 30.0, "elevation_m": 2000},
        ]

        summary = main.summarize_profile(samples)
        delta = main.elevation_delta_summary(samples)

        self.assertEqual(summary["total_ascent_m"], 0)
        self.assertEqual(summary["total_descent_m"], 0)
        self.assertEqual(delta["ascent_m"], 0)
        self.assertEqual(delta["descent_m"], 0)
        self.assertEqual(delta["net_elevation_change_m"], 0)

    def test_gcj02_to_wgs84_moves_china_coordinate(self):
        lng, lat = main.gcj02_to_wgs84(104.0668, 30.5728)

        self.assertAlmostEqual(lng, 104.0642945, places=5)
        self.assertAlmostEqual(lat, 30.5752538, places=5)


class RouteAnalysisTests(unittest.TestCase):
    def test_summarize_profile_reports_coverage_ratio(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 100},
            {"distance_m": 100, "lng": 104.0, "lat": 30.0, "elevation_m": None},
            {"distance_m": 200, "lng": 104.0, "lat": 30.0, "elevation_m": 120},
            {"distance_m": 300, "lng": 104.0, "lat": 30.0, "elevation_m": None},
        ]

        summary = main.summarize_profile(samples)

        self.assertEqual(summary["valid_sample_count"], 2)
        self.assertEqual(summary["coverage_ratio"], 0.5)

    def test_detects_continuous_climb_and_descent_segments(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 500},
            {"distance_m": 500, "lng": 104.0, "lat": 30.0, "elevation_m": 540},
            {"distance_m": 1000, "lng": 104.0, "lat": 30.0, "elevation_m": 610},
            {"distance_m": 1500, "lng": 104.0, "lat": 30.0, "elevation_m": 600},
            {"distance_m": 2000, "lng": 104.0, "lat": 30.0, "elevation_m": 530},
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertEqual(analysis["climb_segments"][0]["elevation_gain_m"], 110)
        self.assertEqual(analysis["climb_segments"][0]["distance_gain_m"], 1000)
        self.assertEqual(analysis["descent_segments"][0]["elevation_loss_m"], 80)
        self.assertEqual(analysis["descent_segments"][0]["distance_gain_m"], 1000)

    def test_merges_short_reverse_inside_long_climb_segment(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 500},
            {"distance_m": 500, "lng": 104.0, "lat": 30.0, "elevation_m": 560},
            {"distance_m": 1000, "lng": 104.0, "lat": 30.0, "elevation_m": 620},
            {"distance_m": 1500, "lng": 104.0, "lat": 30.0, "elevation_m": 600},
            {"distance_m": 2000, "lng": 104.0, "lat": 30.0, "elevation_m": 660},
            {"distance_m": 2500, "lng": 104.0, "lat": 30.0, "elevation_m": 700},
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertEqual(analysis["climb_segments"][0]["start_distance_m"], 0)
        self.assertEqual(analysis["climb_segments"][0]["end_distance_m"], 2500)
        self.assertEqual(analysis["climb_segments"][0]["distance_gain_m"], 2500)
        self.assertEqual(analysis["climb_segments"][0]["elevation_gain_m"], 200)

    def test_splits_climb_segment_when_reverse_tolerance_is_exceeded(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 500},
            {"distance_m": 500, "lng": 104.0, "lat": 30.0, "elevation_m": 560},
            {"distance_m": 1000, "lng": 104.0, "lat": 30.0, "elevation_m": 620},
            {"distance_m": 1500, "lng": 104.0, "lat": 30.0, "elevation_m": 590},
            {"distance_m": 2000, "lng": 104.0, "lat": 30.0, "elevation_m": 580},
            {"distance_m": 2500, "lng": 104.0, "lat": 30.0, "elevation_m": 640},
            {"distance_m": 3000, "lng": 104.0, "lat": 30.0, "elevation_m": 700},
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertEqual(len(analysis["climb_segments"]), 2)
        self.assertTrue(all(segment["distance_gain_m"] < 3000 for segment in analysis["climb_segments"]))

    def test_does_not_detect_elevation_segment_across_missing_elevation_gap(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 100},
            {"distance_m": 200, "lng": 104.0, "lat": 30.0, "elevation_m": 115},
            {"distance_m": 400, "lng": 104.0, "lat": 30.0, "elevation_m": None},
            {"distance_m": 600, "lng": 104.0, "lat": 30.0, "elevation_m": 200},
            {"distance_m": 800, "lng": 104.0, "lat": 30.0, "elevation_m": 215},
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertEqual(analysis["climb_segments"], [])
        self.assertEqual(analysis["descent_segments"], [])

    def test_detects_sustained_mild_climb_with_three_meter_sample_deltas(self):
        samples = [
            {"distance_m": index * 200, "lng": 104.0, "lat": 30.0, "elevation_m": 100 + index * 3}
            for index in range(11)
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertGreaterEqual(analysis["difficulty_level"], 2)
        self.assertEqual(analysis["climb_segments"][0]["distance_gain_m"], 2000)
        self.assertEqual(analysis["climb_segments"][0]["elevation_gain_m"], 30)

    def test_detects_short_steep_four_hundred_meter_climb(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 100},
            {"distance_m": 200, "lng": 104.0, "lat": 30.0, "elevation_m": 115},
            {"distance_m": 400, "lng": 104.0, "lat": 30.0, "elevation_m": 130},
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertGreaterEqual(analysis["difficulty_level"], 2)
        self.assertEqual(analysis["climb_segments"][0]["distance_gain_m"], 400)
        self.assertEqual(analysis["climb_segments"][0]["elevation_gain_m"], 30)

    def test_detects_six_hundred_meter_twenty_five_meter_climb(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 100},
            {"distance_m": 200, "lng": 104.0, "lat": 30.0, "elevation_m": 108.4},
            {"distance_m": 400, "lng": 104.0, "lat": 30.0, "elevation_m": 116.7},
            {"distance_m": 600, "lng": 104.0, "lat": 30.0, "elevation_m": 125},
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertEqual(analysis["difficulty_level"], 2)
        self.assertEqual(analysis["climb_segments"][0]["distance_gain_m"], 600)
        self.assertEqual(analysis["climb_segments"][0]["elevation_gain_m"], 25)

    def test_analysis_retains_more_than_five_key_segments_per_direction(self):
        samples = [{"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 100}]
        distance_m = 0
        for _index in range(7):
            distance_m += 400
            samples.append({"distance_m": distance_m, "lng": 104.0, "lat": 30.0, "elevation_m": 140})
            distance_m += 400
            samples.append({"distance_m": distance_m, "lng": 104.0, "lat": 30.0, "elevation_m": 100})

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertEqual(len(analysis["climb_segments"]), 7)
        self.assertEqual(len(analysis["descent_segments"]), 7)

    def test_analysis_difficulty_is_stable_for_strong_climb_route(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 500},
            {"distance_m": 1000, "lng": 104.0, "lat": 30.0, "elevation_m": 650},
            {"distance_m": 2000, "lng": 104.0, "lat": 30.0, "elevation_m": 900},
        ]

        analysis = main.analyze_profile(samples, main.summarize_profile(samples))

        self.assertEqual(analysis["difficulty_level"], 4)
        self.assertEqual(analysis["difficulty_label"], "强爬升/长下坡需注意")
        self.assertTrue(any("累计爬升" in reason for reason in analysis["reasons"]))

    def test_build_elevation_profile_includes_analysis(self):
        profile = main.build_elevation_profile(
            [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.01, lat=30.0)],
            "wgs84",
            500,
        )

        self.assertIn("analysis", profile)
        self.assertIn("difficulty_label", profile["analysis"])
        self.assertEqual(profile["elevation_model_version"], 7)

    def test_tunnel_correction_preserves_surface_dem_and_interpolates_between_portals(self):
        surface = [2000, 2000, 2000, 2000, 2500, 3000, 2600, 2000, 2000]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 1400,
                    "name": "测试隧道",
                    "confidence": "high",
                    "evidence": ["road"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertEqual(corrections[0]["entrance_anchor"]["elevation_m"], 2000)
        self.assertEqual(corrections[0]["exit_anchor"]["elevation_m"], 2000)
        self.assertEqual([sample["surface_elevation_m"] for sample in samples], surface)
        self.assertEqual([sample["elevation_m"] for sample in samples[3:8]], [2000, 2000, 2000, 2000, 2000])
        self.assertEqual(corrections[0]["corrected_sample_count"], 3)
        self.assertEqual(
            [sample["elevation_source"] for sample in samples[3:8]],
            ["surface_dem", "tunnel_portal_interpolation", "tunnel_portal_interpolation", "tunnel_portal_interpolation", "surface_dem"],
        )

    def test_amap_enter_tunnel_navigation_action_does_not_mark_current_step_as_tunnel(self):
        points, metadata, tunnel_segments = main.parse_amap_route_steps(
            [
                {
                    "road": "G5京昆高速",
                    "instruction": "沿G5京昆高速向南行驶174.7千米直行进入隧道",
                    "action": "直行",
                    "assistant_action": "进入隧道",
                    "polyline": "104.0,30.0;103.0,29.0",
                },
                {
                    "road": "下一段高速",
                    "instruction": "沿下一段高速行驶",
                    "polyline": "103.0,29.0;102.9,28.9",
                },
            ]
        )

        self.assertEqual(len(points), 3)
        self.assertFalse(metadata[0]["is_tunnel"])
        self.assertFalse(metadata[1]["is_tunnel"])
        self.assertEqual(tunnel_segments, [])

    def test_amap_only_uses_named_plausibly_sized_tunnel_steps(self):
        _points, metadata, tunnel_segments = main.parse_amap_route_steps(
            [
                {
                    "road": "隧道入口连接道",
                    "assistant_action": "进入隧道",
                    "polyline": "103.995,30.0;104.0,30.0",
                },
                {
                    "road": "测试隧道",
                    "instruction": "沿测试隧道行驶2.0千米",
                    "polyline": "104.0,30.0;104.018,30.0",
                },
                {
                    "road": "第二处隧道入口连接道",
                    "assistant_action": "进入隧道",
                    "polyline": "104.018,30.0;104.02,30.0",
                },
                {
                    "road": "超长测试隧道",
                    "instruction": "沿超长测试隧道行驶20千米",
                    "polyline": "104.02,30.0;104.218,30.0",
                },
            ]
        )

        self.assertTrue(metadata[1]["is_tunnel"])
        self.assertEqual(metadata[1]["tunnel_confidence"], "high")
        self.assertFalse(metadata[3]["is_tunnel"])
        self.assertEqual(metadata[3]["tunnel_confidence"], "candidate")
        self.assertEqual([segment["name"] for segment in tunnel_segments], ["测试隧道", "超长测试隧道"])
        self.assertEqual([segment["confidence"] for segment in tunnel_segments], ["high", "candidate"])

    def test_consecutive_short_named_tunnel_steps_remain_high_confidence(self):
        _points, metadata, tunnel_segments = main.parse_amap_route_steps(
            [
                {
                    "road": "入口连接道",
                    "assistant_action": "进入隧道",
                    "polyline": "104.000,30.000;104.002,30.000",
                },
                {
                    "road": "一号隧道",
                    "assistant_action": "进入隧道",
                    "polyline": "104.002,30.000;104.012,30.000",
                },
                {
                    "road": "二号隧道",
                    "polyline": "104.012,30.000;104.022,30.000",
                },
            ]
        )

        self.assertTrue(metadata[1]["is_tunnel"])
        self.assertTrue(metadata[2]["is_tunnel"])
        self.assertEqual([segment["confidence"] for segment in tunnel_segments], ["high", "high"])

    def test_adjacent_different_named_tunnels_are_not_merged(self):
        segments = main.merge_tunnel_segments(
            [
                {"start_distance_m": 100, "end_distance_m": 500, "name": "一号隧道", "confidence": "high"},
                {"start_distance_m": 500, "end_distance_m": 900, "name": "二号隧道", "confidence": "high"},
            ]
        )

        self.assertEqual(len(segments), 2)

    def test_adjacent_named_tunnels_use_one_outer_portal_corridor(self):
        surface = [1000, 1000, 1000, 1100, 1450, 1800, 2100, 2300, 2200, 2050, 1800, 1500, 1200, 1040, 1040]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]
        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 1400,
                    "name": "一号隧道",
                    "confidence": "high",
                    "evidence": ["road", "previous_assistant_action"],
                },
                {
                    "start_distance_m": 1400,
                    "end_distance_m": 2600,
                    "name": "二号隧道",
                    "confidence": "high",
                    "evidence": ["road", "previous_assistant_action"],
                    "contains_mixed_bridge": True,
                },
            ],
            200,
        )

        self.assertEqual(len(corrections), 1)
        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertEqual(corrections[0]["correction_mode"], "full_corridor")
        self.assertEqual([item["name"] for item in corrections[0]["source_segments"]], ["一号隧道", "二号隧道"])
        self.assertTrue(all(sample["surface_elevation_m"] == surface[index] for index, sample in enumerate(samples)))
        corridor_samples = samples[3:14]
        self.assertTrue(all(sample["elevation_source"] == "tunnel_portal_interpolation" for sample in corridor_samples))
        self.assertLessEqual(
            max(
                abs(float(corridor_samples[index]["elevation_m"]) - float(corridor_samples[index - 1]["elevation_m"]))
                for index in range(1, len(corridor_samples))
            ),
            5,
        )

    def test_adjacent_candidate_tunnels_do_not_form_a_full_corridor(self):
        segments = [
            {
                "start_distance_m": 600,
                "end_distance_m": 1400,
                "name": "候选一号隧道",
                "confidence": "candidate",
                "evidence": ["road", "previous_assistant_action"],
            },
            {
                "start_distance_m": 1400,
                "end_distance_m": 2200,
                "name": "候选二号隧道",
                "confidence": "candidate",
                "evidence": ["road", "previous_assistant_action"],
            },
        ]

        corridors, covered = main.build_tunnel_corridors(segments)

        self.assertEqual(corridors, [])
        self.assertEqual(covered, set())

    def test_route_start_tunnel_corridor_does_not_use_the_first_surface_sample_as_a_portal(self):
        samples = [
            {
                "distance_m": distance_m,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": 1000,
                "surface_elevation_m": 1000,
                "elevation_source": "surface_dem",
            }
            for distance_m in range(0, 8001, 200)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 200,
                    "end_distance_m": 3000,
                    "name": "一号隧道",
                    "confidence": "high",
                    "evidence": ["road", "previous_assistant_action"],
                },
                {
                    "start_distance_m": 3000,
                    "end_distance_m": 6000,
                    "name": "二号隧道",
                    "confidence": "high",
                    "evidence": ["road", "previous_assistant_action"],
                },
            ],
            200,
        )

        self.assertEqual(len(corrections), 1)
        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "untrusted_route_start_portal")
        self.assertNotIn("correction_mode", corrections[0])
        self.assertIsNone(samples[0]["elevation_m"])
        self.assertEqual(samples[0]["elevation_source"], "surface_dem_tunnel_unresolved")
        self.assertIsNone(samples[1]["elevation_m"])
        self.assertEqual(samples[1]["surface_elevation_m"], 1000)
        self.assertEqual(samples[1]["elevation_source"], "surface_dem_tunnel_unresolved")
        self.assertEqual(samples[31]["elevation_m"], 1000)

    def test_route_start_high_confidence_tunnel_does_not_use_the_first_surface_sample_as_a_portal(self):
        surface = [1000, 1000, 1500, 1600, 1400, 1000, 1000]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation_m,
                "surface_elevation_m": elevation_m,
                "elevation_source": "surface_dem",
            }
            for index, elevation_m in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [{"start_distance_m": 200, "end_distance_m": 1000, "name": "路线起点隧道", "confidence": "high", "evidence": ["road"]}],
            200,
        )

        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "untrusted_route_start_portal")
        self.assertTrue(all(sample["elevation_m"] is None for sample in samples[:6]))
        self.assertEqual([sample["surface_elevation_m"] for sample in samples], surface)

    def test_untrusted_route_start_portal_blanks_the_gap_before_the_named_tunnel(self):
        samples = [
            {
                "distance_m": distance_m,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": 1300,
                "surface_elevation_m": 1300,
                "elevation_source": "surface_dem",
            }
            for distance_m in range(0, 1601, 200)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 300,
                    "end_distance_m": 1200,
                    "name": "起点附近候选隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["reason"], "untrusted_route_start_portal")
        self.assertTrue(all(sample["elevation_m"] is None for sample in samples[:7]))
        self.assertTrue(
            all(sample["elevation_source"] == "surface_dem_tunnel_unresolved" for sample in samples[:7])
        )
        self.assertEqual(samples[7]["elevation_m"], 1300)

    def test_tunnel_correction_rejects_unnamed_or_oversized_segments(self):
        samples = [
            {
                "distance_m": distance_m,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": 2000,
                "surface_elevation_m": 2000,
                "elevation_source": "surface_dem",
            }
            for distance_m in range(0, 12_001, 200)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {"start_distance_m": 200, "end_distance_m": 1000, "name": "", "confidence": "high"},
                {"start_distance_m": 200, "end_distance_m": 11_000, "name": "超长隧道", "confidence": "high"},
            ],
            200,
        )

        self.assertEqual(corrections, [])
        self.assertTrue(all(sample["elevation_source"] == "surface_dem" for sample in samples))

    def test_tunnel_correction_keeps_independent_valid_segments_on_long_routes(self):
        segment_distance_m = main.TUNNEL_MAX_CORRECTION_DISTANCE_M
        segment_count = 8
        segment_stride_m = segment_distance_m + 200
        tunnel_segments = [
            {
                "start_distance_m": 600 + index * segment_stride_m,
                "end_distance_m": 600 + index * segment_stride_m + segment_distance_m,
                "name": f"{index + 1}号测试隧道",
                "confidence": "high",
                "evidence": ["road"],
            }
            for index in range(segment_count)
        ]
        final_distance_m = int(tunnel_segments[-1]["end_distance_m"]) + 200
        samples = []
        for distance_m in range(0, final_distance_m + 1, 200):
            inside_tunnel_peak = any(
                segment["start_distance_m"] + 400 <= distance_m <= segment["end_distance_m"] - 400
                for segment in tunnel_segments
            )
            elevation_m = 2500 if inside_tunnel_peak else 2000
            samples.append(
                {
                    "distance_m": distance_m,
                    "lng": 104.0,
                    "lat": 30.0,
                    "elevation_m": elevation_m,
                    "surface_elevation_m": elevation_m,
                    "elevation_source": "surface_dem",
                }
            )

        corrections = main.apply_tunnel_elevation_corrections(samples, tunnel_segments, 200)

        self.assertEqual(len(corrections), segment_count)
        self.assertTrue(all(item["status"] == "corrected" for item in corrections))
        self.assertTrue(any(sample["elevation_source"] == "tunnel_portal_interpolation" for sample in samples))

    def test_long_named_tunnel_candidate_infers_exit_from_surface_return(self):
        surface = [2000, 2000, 2000, 2000, 2100, 2500, 3000, 2900, 2400, 2050, 2020, 2010, 2000, 1990]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 12_400,
                    "name": "长距离测试隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertIn("surface_peak_and_portal_return", corrections[0]["evidence"])
        self.assertLess(corrections[0]["end_distance_m"], 12_000)
        self.assertLessEqual(corrections[0]["distance_m"], main.TUNNEL_INFERRED_MAX_DISTANCE_M)
        self.assertGreaterEqual(corrections[0]["corrected_sample_count"], 5)
        self.assertEqual(samples[6]["elevation_source"], "tunnel_portal_interpolation")
        self.assertEqual(samples[-1]["elevation_source"], "surface_dem")

    def test_named_tunnel_candidate_corrects_moderate_surface_peak(self):
        surface = [1000, 1000, 1000, 1000, 1120, 1200, 1180, 1020, 1010, 1000, 995]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 10_400,
                    "name": "中等埋深测试隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertGreaterEqual(corrections[0]["corrected_sample_count"], 3)
        self.assertEqual(samples[5]["elevation_source"], "tunnel_portal_interpolation")

    def test_named_candidate_with_plausible_portals_replaces_the_full_tunnel_profile(self):
        surface = [1000, 1000, 1000, 900, 1300, 850, 1200, 950, 1040, 1040, 1040]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 1600,
                    "name": "长坡测试隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertEqual(corrections[0]["correction_mode"], "full_tunnel")
        self.assertEqual(corrections[0]["corrected_sample_count"], 6)
        self.assertTrue(
            all(sample["elevation_source"] == "tunnel_portal_interpolation" for sample in samples[3:9])
        )
        self.assertEqual([sample["surface_elevation_m"] for sample in samples], surface)

    def test_route_start_candidate_tunnel_does_not_invent_a_climb_from_surface_dem(self):
        knots = [(0, 1372.0), (1000, 1756.0), (5000, 1594.0), (10_000, 1468.0), (10_600, 1482.0), (20_000, 1198.0)]

        def surface_at(distance_m):
            for index in range(1, len(knots)):
                start_distance_m, start_elevation_m = knots[index - 1]
                end_distance_m, end_elevation_m = knots[index]
                if distance_m <= end_distance_m:
                    ratio = (distance_m - start_distance_m) / (end_distance_m - start_distance_m)
                    return round(start_elevation_m + (end_elevation_m - start_elevation_m) * ratio, 1)
            return knots[-1][1]

        samples = [
            {
                "distance_m": distance_m,
                "lng": 97.9096,
                "lat": 24.5646,
                "elevation_m": surface_at(distance_m),
                "surface_elevation_m": surface_at(distance_m),
                "elevation_source": "surface_dem",
            }
            for distance_m in range(0, 20_001, 200)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 172.8,
                    "end_distance_m": 10_525.3,
                    "name": "户撒隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "untrusted_route_start_portal")
        self.assertNotIn("correction_mode", corrections[0])
        self.assertIsNone(samples[0]["elevation_m"])
        self.assertEqual(samples[0]["surface_elevation_m"], 1372.0)
        self.assertEqual(samples[0]["elevation_source"], "surface_dem_tunnel_unresolved")
        self.assertIsNone(samples[5]["elevation_m"])
        self.assertEqual(samples[5]["surface_elevation_m"], 1756.0)
        self.assertEqual(samples[5]["elevation_source"], "surface_dem_tunnel_unresolved")
        self.assertEqual(samples[-1]["elevation_m"], 1198.0)

    def test_overlong_named_candidate_does_not_flatten_the_full_profile(self):
        surface = []
        for distance_m in range(0, 13_401, 200):
            if distance_m == 0:
                elevation_m = 1000.0
            elif distance_m >= 13_200:
                elevation_m = 1040.0
            else:
                baseline_m = 1000.0 + 40.0 * max(0, distance_m - 200) / 12_800.0
                elevation_m = baseline_m + 120.0 if distance_m in {6000, 6200} else baseline_m - 50.0
            surface.append(elevation_m)
        surface = [1000.0, 1000.0] + surface
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation_m,
                "surface_elevation_m": elevation_m,
                "elevation_source": "surface_dem",
            }
            for index, elevation_m in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 13_400,
                    "name": "地图误标超长隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertNotIn("correction_mode", corrections[0])
        self.assertEqual(corrections[0]["corrected_sample_count"], 2)
        self.assertEqual(samples[3]["elevation_source"], "surface_dem")
        self.assertEqual(samples[32]["elevation_source"], "tunnel_portal_interpolation")

    def test_tunnel_candidate_skips_an_early_implausible_surface_return(self):
        surface = [1000, 1000, 1000, 1000, 1300, 1150, 1140, 1130, 1080, 1040, 1020, 1010, 1000, 995]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 3400,
                    "name": "出口推断测试隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertIn("surface_peak_and_portal_return", corrections[0]["evidence"])
        self.assertGreater(corrections[0]["end_distance_m"], 1400)
        self.assertLess(corrections[0]["end_distance_m"], 3400)

    def test_single_strong_tunnel_surface_spike_is_corrected(self):
        surface = [1000, 1000, 1000, 1000, 1090, 1000, 1000]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [{"start_distance_m": 600, "end_distance_m": 1000, "name": "短隧道", "confidence": "high", "evidence": ["road"]}],
            200,
        )

        self.assertEqual(corrections[0]["status"], "corrected")
        self.assertEqual(corrections[0]["corrected_sample_count"], 1)
        self.assertEqual(samples[4]["elevation_m"], 1000)
        self.assertEqual(samples[4]["surface_elevation_m"], 1090)

    def test_long_tunnel_candidate_without_surface_return_is_not_corrected(self):
        surface = [2000, 2000] + [2000 + index * 100 for index in range(12)]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation_m,
                "surface_elevation_m": elevation_m,
                "elevation_source": "surface_dem",
            }
            for index, elevation_m in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 600,
                    "end_distance_m": 2600,
                    "name": "持续爬升测试隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(len(corrections), 1)
        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "missing_portal_anchor")
        self.assertTrue(all(sample["elevation_source"] == "surface_dem" for sample in samples[:3]))
        self.assertTrue(all(sample["elevation_source"] == "surface_dem_tunnel_unresolved" for sample in samples[3:]))
        self.assertTrue(all(sample["elevation_m"] is None for sample in samples[3:]))
        self.assertEqual([sample["surface_elevation_m"] for sample in samples], surface)

    def test_oversized_candidate_does_not_blank_an_untrusted_forty_four_kilometer_step(self):
        samples = [
            {
                "distance_m": distance_m,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": 1500,
                "surface_elevation_m": 1500,
                "elevation_source": "surface_dem",
            }
            for distance_m in range(0, 46_001, 1000)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 500,
                    "end_distance_m": 44_500,
                    "name": "地图聚合误标隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            1000,
        )

        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "candidate_distance_exceeds_limit")
        self.assertEqual(corrections[0]["corrected_sample_count"], 0)
        self.assertEqual(corrections[0]["unresolved_sample_count"], 0)
        self.assertTrue(all(sample["elevation_m"] == 1500 for sample in samples))
        self.assertTrue(all(sample["elevation_source"] == "surface_dem" for sample in samples))

    def test_oversized_candidate_in_the_middle_of_a_route_is_not_corrected_or_blanked(self):
        samples = []
        for distance_m in range(0, 66_001, 200):
            elevation_m = 1300 if 30_000 <= distance_m <= 31_000 else 1000
            samples.append(
                {
                    "distance_m": distance_m,
                    "lng": 104.0,
                    "lat": 30.0,
                    "elevation_m": elevation_m,
                    "surface_elevation_m": elevation_m,
                    "elevation_source": "surface_dem",
                }
            )

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [
                {
                    "start_distance_m": 10_000,
                    "end_distance_m": 54_000,
                    "name": "中段地图聚合误标隧道",
                    "confidence": "candidate",
                    "evidence": ["road", "previous_assistant_action"],
                }
            ],
            200,
        )

        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "candidate_distance_exceeds_limit")
        self.assertEqual(corrections[0]["corrected_sample_count"], 0)
        self.assertEqual(corrections[0]["unresolved_sample_count"], 0)
        self.assertEqual(samples[150]["elevation_m"], 1300)
        self.assertEqual(samples[150]["elevation_source"], "surface_dem")

    def test_tunnel_correction_does_not_fabricate_without_both_portal_anchors(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": None, "surface_elevation_m": None, "elevation_source": "unavailable"},
            {"distance_m": 200, "lng": 104.0, "lat": 30.0, "elevation_m": None, "surface_elevation_m": None, "elevation_source": "unavailable"},
            {"distance_m": 400, "lng": 104.0, "lat": 30.0, "elevation_m": 2500, "surface_elevation_m": 2500, "elevation_source": "surface_dem"},
            {"distance_m": 600, "lng": 104.0, "lat": 30.0, "elevation_m": 2000, "surface_elevation_m": 2000, "elevation_source": "surface_dem"},
            {"distance_m": 800, "lng": 104.0, "lat": 30.0, "elevation_m": 2000, "surface_elevation_m": 2000, "elevation_source": "surface_dem"},
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [{"start_distance_m": 200, "end_distance_m": 600, "name": "测试隧道", "confidence": "high", "evidence": ["road"]}],
            200,
        )

        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "missing_portal_anchor")
        self.assertIsNone(corrections[0]["entrance_anchor"])
        self.assertIsNone(samples[2]["elevation_m"])
        self.assertEqual(samples[2]["surface_elevation_m"], 2500)
        self.assertEqual(samples[2]["elevation_source"], "surface_dem_tunnel_unresolved")

    def test_tunnel_correction_does_not_use_distant_anchors_for_coarse_sampling(self):
        samples = [
            {
                "distance_m": distance_m,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation_m,
                "surface_elevation_m": elevation_m,
                "elevation_source": "surface_dem",
            }
            for distance_m, elevation_m in ((0, 2000), (2000, 2500), (4000, 2000))
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [{"start_distance_m": 1000, "end_distance_m": 3000, "name": "测试隧道", "confidence": "high", "evidence": ["road"]}],
            2000,
        )

        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "missing_portal_anchor")
        self.assertIsNone(corrections[0]["entrance_anchor"])
        self.assertIsNone(corrections[0]["exit_anchor"])
        self.assertIsNone(samples[1]["elevation_m"])
        self.assertEqual(samples[1]["surface_elevation_m"], 2500)
        self.assertEqual(samples[1]["elevation_source"], "surface_dem_tunnel_unresolved")

    def test_tunnel_correction_rejects_implausible_portal_elevation_change(self):
        surface = [2000, 2000, 2000, 2500, 3000, 3000, 2600, 2500, 2500]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        corrections = main.apply_tunnel_elevation_corrections(
            samples,
            [{"start_distance_m": 600, "end_distance_m": 1400, "name": "测试隧道", "confidence": "high", "evidence": ["road"]}],
            200,
        )

        self.assertEqual(corrections[0]["status"], "uncorrected")
        self.assertEqual(corrections[0]["reason"], "implausible_portal_elevation_change")
        self.assertEqual(corrections[0]["entrance_anchor"]["elevation_m"], 2000)
        self.assertEqual(corrections[0]["exit_anchor"]["elevation_m"], 2500)
        self.assertEqual(
            [sample["elevation_m"] for sample in samples],
            [2000, 2000, 2000, None, None, None, None, None, 2500],
        )
        self.assertEqual([sample["surface_elevation_m"] for sample in samples], surface)

    def test_build_elevation_profile_summarizes_corrected_tunnel_elevation(self):
        sampled_points = [
            {"distance_m": index * 200, "lng": 104.0 + index * 0.001, "lat": 30.0}
            for index in range(9)
        ]
        surface = iter([2000, 2000, 2000, 2000, 2500, 3000, 2600, 2000, 2000])

        with mock.patch.object(main, "sample_route", return_value=sampled_points), mock.patch.object(
            main.store,
            "elevation_at",
            side_effect=lambda _lng, _lat: next(surface),
        ):
            profile = main.build_elevation_profile(
                [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.008, lat=30.0)],
                "wgs84",
                200,
                [
                    {
                        "start_distance_m": 600,
                        "end_distance_m": 1400,
                        "name": "测试隧道",
                        "confidence": "high",
                        "evidence": ["road"],
                    }
                ],
            )

        self.assertEqual(profile["summary"]["max_elevation_m"], 2000)
        self.assertEqual(max(sample["surface_elevation_m"] for sample in profile["samples"]), 3000)
        self.assertEqual(profile["tunnel_segments"][0]["status"], "corrected")

    def test_named_bridge_surface_v_is_localized_as_unconfirmed_deck_estimate(self):
        surface = [1496, 1490, 1471, 1318, 1250, 1206, 1320, 1388, 1435, 1435, 1448]
        samples = [
            {
                "distance_m": 28_800 + index * 200,
                "lng": 98.665 + index * 0.00158,
                "lat": 24.841 - index * 0.00108,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]
        route_steps = [
            {
                "start_distance_m": 20_215.7,
                "end_distance_m": 45_576.0,
                "distance_m": 25_360.3,
                "road": "鹿山隧道",
                "instruction": "沿鹿山隧道途径S10保腾高速、龙江特大桥向东南行驶25.3千米直行进入隧道",
                "bridge_names": ["龙江特大桥"],
            }
        ]

        estimates = main.apply_bridge_elevation_estimates(samples, route_steps, 200)

        self.assertEqual(len(estimates), 1)
        self.assertEqual(estimates[0]["name"], "龙江特大桥")
        self.assertEqual(estimates[0]["status"], "estimated")
        self.assertEqual(estimates[0]["start_distance_m"], 29_200)
        self.assertEqual(estimates[0]["end_distance_m"], 30_400)
        self.assertEqual(estimates[0]["estimated_sample_count"], 5)
        self.assertEqual([sample["surface_elevation_m"] for sample in samples], surface)
        estimated_samples = samples[3:8]
        self.assertTrue(all(sample["elevation_m"] is None for sample in estimated_samples))
        self.assertTrue(all(sample["elevation_source"] == "bridge_deck_estimate" for sample in estimated_samples))
        self.assertTrue(all(sample["structure_type"] == "bridge" for sample in estimated_samples))
        self.assertTrue(all(sample["structure_name"] == "龙江特大桥" for sample in estimated_samples))
        self.assertEqual(
            [sample["estimated_elevation_m"] for sample in estimated_samples],
            [1465.0, 1459.0, 1453.0, 1447.0, 1441.0],
        )
        summary = main.summarize_profile(samples)
        self.assertEqual(summary["total_ascent_m"], 13)
        self.assertEqual(summary["total_descent_m"], 25)

    def test_build_elevation_profile_exposes_bridge_estimate_without_counting_false_valley(self):
        sampled_points = [
            {"distance_m": 28_800 + index * 200, "lng": 98.665 + index * 0.00158, "lat": 24.841 - index * 0.00108}
            for index in range(11)
        ]
        surface = iter([1496, 1490, 1471, 1318, 1250, 1206, 1320, 1388, 1435, 1435, 1448])
        route_steps = [
            {
                "start_distance_m": 20_215.7,
                "end_distance_m": 45_576.0,
                "distance_m": 25_360.3,
                "road": "鹿山隧道",
                "instruction": "沿鹿山隧道途径S10保腾高速、龙江特大桥向东南行驶25.3千米直行进入隧道",
                "bridge_names": ["龙江特大桥"],
            }
        ]

        with mock.patch.object(main, "sample_route", return_value=sampled_points), mock.patch.object(
            main.store,
            "elevation_at",
            side_effect=lambda _lng, _lat: next(surface),
        ):
            profile = main.build_elevation_profile(
                [main.Point(lng=98.665, lat=24.841), main.Point(lng=98.681, lat=24.830)],
                "wgs84",
                200,
                [],
                route_steps,
            )

        self.assertEqual(profile["elevation_model_version"], 7)
        self.assertEqual(profile["bridge_segments"][0]["name"], "龙江特大桥")
        self.assertEqual(profile["bridge_segments"][0]["status"], "estimated")
        self.assertEqual(profile["summary"]["total_ascent_m"], 13)
        self.assertEqual(profile["summary"]["total_descent_m"], 25)
        self.assertTrue(
            all(segment["end_distance_m"] <= 29_200 or segment["start_distance_m"] >= 30_400 for segment in profile["analysis"]["climb_segments"])
        )
        self.assertTrue(
            all(segment["end_distance_m"] <= 29_200 or segment["start_distance_m"] >= 30_400 for segment in profile["analysis"]["descent_segments"])
        )

    def test_bridge_like_v_without_named_bridge_evidence_is_not_modified(self):
        surface = [1471, 1318, 1250, 1206, 1320, 1388, 1435]
        samples = [
            {
                "distance_m": 29_200 + index * 200,
                "lng": 98.668 + index * 0.00158,
                "lat": 24.839 - index * 0.00108,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        estimates = main.apply_bridge_elevation_estimates(
            samples,
            [{"start_distance_m": 20_000, "end_distance_m": 46_000, "instruction": "沿S10保腾高速向东南行驶"}],
            200,
        )

        self.assertEqual(estimates, [])
        self.assertEqual([sample["elevation_m"] for sample in samples], surface)
        self.assertTrue(all(sample["elevation_source"] == "surface_dem" for sample in samples))

    def test_named_bridge_without_deep_steep_v_is_not_modified(self):
        surface = [1471, 1464, 1458, 1453, 1448, 1442, 1435]
        samples = [
            {
                "distance_m": 29_200 + index * 200,
                "lng": 98.668 + index * 0.00158,
                "lat": 24.839 - index * 0.00108,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        estimates = main.apply_bridge_elevation_estimates(
            samples,
            [
                {
                    "start_distance_m": 20_000,
                    "end_distance_m": 46_000,
                    "instruction": "沿S10保腾高速途径龙江特大桥向东南行驶",
                    "bridge_names": ["龙江特大桥"],
                }
            ],
            200,
        )

        self.assertEqual(estimates, [])
        self.assertEqual([sample["elevation_m"] for sample in samples], surface)

    def test_one_bridge_name_does_not_guess_between_multiple_surface_valleys(self):
        surface = [1000, 800, 1000, 1000, 800, 1000]
        samples = [
            {
                "distance_m": index * 200,
                "lng": 104.0 + index * 0.001,
                "lat": 30.0,
                "elevation_m": elevation,
                "surface_elevation_m": elevation,
                "elevation_source": "surface_dem",
            }
            for index, elevation in enumerate(surface)
        ]

        estimates = main.apply_bridge_elevation_estimates(
            samples,
            [
                {
                    "start_distance_m": 0,
                    "end_distance_m": 1000,
                    "instruction": "沿测试大桥行驶",
                    "bridge_names": ["测试大桥"],
                }
            ],
            200,
        )

        self.assertEqual(estimates, [])
        self.assertEqual([sample["elevation_m"] for sample in samples], surface)

    def test_amap_step_extracts_named_bridge_without_marking_whole_mixed_step(self):
        _points, metadata, _tunnel_segments = main.parse_amap_route_steps(
            [
                {
                    "road": "鹿山隧道",
                    "instruction": "沿鹿山隧道途径S10保腾高速、龙江特大桥向东南行驶25.3千米直行进入隧道",
                    "assistant_action": "进入隧道",
                    "polyline": "98.60,24.90;98.80,24.70",
                }
            ]
        )

        self.assertEqual(metadata[0]["bridge_names"], ["龙江特大桥"])
        self.assertGreater(metadata[0]["distance_m"], main.BRIDGE_MAX_ESTIMATE_DISTANCE_M)

    def test_build_driving_options_returns_independent_analysis(self):
        routes = [
            {
                "distance_m": 1000,
                "duration_s": 100,
                "points": [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.01, lat=30.0)],
            },
            {
                "distance_m": 2000,
                "duration_s": 200,
                "points": [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.02, lat=30.0)],
            },
        ]

        result = main.build_driving_options(routes, sample_interval_m=500)

        self.assertEqual(len(result["options"]), 2)
        self.assertEqual(result["options"][0]["index"], 0)
        self.assertIn("analysis", result["options"][0])
        self.assertIn("route", result["options"][1])

    def test_build_route_profile_projects_waypoint_distance(self):
        points = [
            main.Point(lng=104.0, lat=30.0),
            main.Point(lng=104.01, lat=30.0),
            main.Point(lng=104.02, lat=30.0),
        ]
        route = {"distance_m": 2000, "duration_s": 200, "points": points}
        waypoint = main.Point(lng=104.0101, lat=30.0)

        profile = main.build_route_profile(route, 500, [waypoint])

        waypoints = profile["route"]["waypoints"]
        self.assertEqual(len(waypoints), 1)
        self.assertIn("distance_m", waypoints[0])
        self.assertGreater(waypoints[0]["distance_m"], 0)
        self.assertLess(waypoints[0]["distance_m"], route["distance_m"])

    def test_build_route_profile_includes_ev_analysis_without_vehicle_context(self):
        points = [
            main.Point(lng=104.0, lat=30.0),
            main.Point(lng=104.01, lat=30.0),
            main.Point(lng=104.02, lat=30.0),
        ]
        route = {"distance_m": 2000, "duration_s": 200, "points": points}

        profile = main.build_route_profile(route, 500)

        self.assertIn("ev_analysis", profile)
        ev_analysis = profile["ev_analysis"]
        self.assertEqual([item["distance_m"] for item in ev_analysis["trend_windows"][:2]], [5000, 10000])
        self.assertIn("仅供参考", ev_analysis["reference_disclaimer"])
        self.assertIn("remaining_ascent_m", ev_analysis)
        self.assertIn("highest_point_ahead", ev_analysis)

    def test_build_route_profile_uses_optional_ev_context_for_range_pressure(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 500},
            {"distance_m": 10000, "lng": 104.0, "lat": 30.0, "elevation_m": 900},
            {"distance_m": 20000, "lng": 104.0, "lat": 30.0, "elevation_m": 700},
            {"distance_m": 30000, "lng": 104.0, "lat": 30.0, "elevation_m": 650},
        ]
        ev_context = main.EvContext(displayed_range_km=25, reserve_range_km=5)

        ev_analysis = main.build_ev_analysis(samples, main.summarize_profile(samples), ev_context)

        self.assertGreaterEqual(ev_analysis["energy_pressure_level"], 3)
        self.assertIn("续航", ev_analysis["energy_pressure_label"])
        self.assertTrue(any("表显续航" in reason for reason in ev_analysis["reasons"]))

    def test_ev_trend_window_reports_unavailable_for_all_missing_elevation(self):
        samples = [
            {"distance_m": distance_m, "lng": 104.0, "lat": 30.0, "elevation_m": None}
            for distance_m in range(0, 5001, 1000)
        ]

        window = main.build_ev_trend_windows(samples)[0]

        self.assertEqual(window["status"], "unavailable")
        self.assertEqual(window["valid_sample_count"], 0)
        self.assertEqual(window["comparable_distance_m"], 0)
        self.assertEqual(window["coverage_ratio"], 0)
        self.assertIn("数据不足", window["energy_hint"])
        analysis = main.build_ev_analysis(samples, main.summarize_profile(samples))
        self.assertEqual(analysis["elevation_status"], "unavailable")
        self.assertIsNone(analysis["energy_pressure_level"])
        self.assertEqual(analysis["energy_pressure_label"], "高程数据不足")
        self.assertTrue(any("数据不足" in reason for reason in analysis["reasons"]))
        self.assertIn("暂不判断", analysis["advice"])

    def test_ev_trend_window_does_not_compare_elevations_across_a_missing_gap(self):
        samples = [
            {"distance_m": 0, "lng": 104.0, "lat": 30.0, "elevation_m": 1000},
            {"distance_m": 1000, "lng": 104.0, "lat": 30.0, "elevation_m": None},
            {"distance_m": 2000, "lng": 104.0, "lat": 30.0, "elevation_m": 900},
        ]

        window = main.build_ev_trend_windows(samples)[0]

        self.assertEqual(window["status"], "unavailable")
        self.assertEqual(window["valid_sample_count"], 2)
        self.assertEqual(window["comparable_distance_m"], 0)
        self.assertIn("数据不足", window["energy_hint"])

    def test_missing_elevation_keeps_an_independent_range_shortfall_warning(self):
        samples = [
            {"distance_m": distance_m, "lng": 104.0, "lat": 30.0, "elevation_m": None}
            for distance_m in (0, 10_000, 20_000, 30_000)
        ]

        analysis = main.build_ev_analysis(
            samples,
            main.summarize_profile(samples),
            main.EvContext(displayed_range_km=25, reserve_range_km=5),
        )

        self.assertEqual(analysis["elevation_status"], "unavailable")
        self.assertEqual(analysis["energy_pressure_level"], 4)
        self.assertIn("仅按表显续航", analysis["energy_pressure_label"])
        self.assertIn("建议先补能", analysis["advice"])

    def test_missing_elevation_option_is_not_recommended_as_easier_or_more_efficient(self):
        unavailable_profile = {
            "summary": {"distance_m": 10_000, "total_ascent_m": 0, "total_descent_m": 0, "coverage_ratio": 0},
            "route": {"duration_s": 1000},
            "ev_analysis": {
                "energy_pressure_level": None,
                "elevation_status": "unavailable",
                "trend_windows": [{"status": "unavailable"}],
            },
        }
        available_profile = {
            "summary": {"distance_m": 11_000, "total_ascent_m": 100, "total_descent_m": 50, "coverage_ratio": 1},
            "route": {"duration_s": 1100},
            "ev_analysis": {
                "energy_pressure_level": 2,
                "elevation_status": "available",
                "trend_windows": [{"status": "available"}],
            },
        }
        routes = [
            {"distance_m": 10_000, "duration_s": 1000, "points": []},
            {"distance_m": 11_000, "duration_s": 1100, "points": []},
        ]

        with mock.patch.object(main, "build_route_profile", side_effect=[unavailable_profile, available_profile]):
            result = main.build_driving_options(routes, sample_interval_m=200)

        self.assertNotIn("更少爬升", result["options"][0]["recommendation_tags"])
        self.assertNotIn("更省电参考", result["options"][0]["recommendation_tags"])
        self.assertIn("更少爬升", result["options"][1]["recommendation_tags"])
        self.assertIn("更省电参考", result["options"][1]["recommendation_tags"])

    def test_partial_front_window_does_not_make_a_low_coverage_route_energy_eligible(self):
        partial_profile = {
            "summary": {"distance_m": 100_000, "total_ascent_m": 20, "total_descent_m": 0, "coverage_ratio": 0.03},
            "route": {"duration_s": 5000},
            "ev_analysis": {
                "energy_pressure_level": None,
                "elevation_status": "unavailable",
                "trend_windows": [{"status": "available", "coverage_ratio": 0.5}],
            },
        }

        with mock.patch.object(main, "build_route_profile", return_value=partial_profile):
            result = main.build_driving_options(
                [{"distance_m": 100_000, "duration_s": 5000, "points": []}],
                sample_interval_m=500,
            )

        self.assertNotIn("更少爬升", result["options"][0]["recommendation_tags"])
        self.assertNotIn("更省电参考", result["options"][0]["recommendation_tags"])

    def test_build_driving_options_adds_ev_recommendation_tags(self):
        routes = [
            {
                "distance_m": 30000,
                "duration_s": 1800,
                "points": [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.3, lat=30.0)],
            },
            {
                "distance_m": 33000,
                "duration_s": 2000,
                "points": [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.1, lat=30.15), main.Point(lng=104.3, lat=30.0)],
            },
        ]

        result = main.build_driving_options(routes, sample_interval_m=1000)

        tags = [tag for option in result["options"] for tag in option["recommendation_tags"]]
        self.assertIn("更省电参考", tags)
        self.assertTrue(any(tag in tags for tag in ["爬升更平缓", "下降回收多", "高程波动大"]))


class PlaceSuggestionTests(unittest.TestCase):
    def test_parse_amap_tips_filters_items_without_location(self):
        payload = {
            "tips": [
                {
                    "id": "B001",
                    "name": "春熙路",
                    "district": "四川省成都市锦江区",
                    "address": "春熙路",
                    "location": "104.080989,30.657689",
                },
                {"id": "B002", "name": "空位置", "district": "四川省成都市", "address": [], "location": []},
            ]
        }

        suggestions = main.parse_amap_tips(payload, limit=10)

        self.assertEqual(len(suggestions), 1)
        self.assertEqual(suggestions[0]["name"], "春熙路")
        self.assertEqual(suggestions[0]["provider"], "amap")
        self.assertEqual(suggestions[0]["location"], {"lng": 104.080989, "lat": 30.657689})

    def test_keyword_with_region_name_disables_nearby_bias(self):
        self.assertTrue(main.keyword_has_explicit_region("成都市春熙路"))
        self.assertTrue(main.keyword_has_explicit_region("四川九寨沟"))
        self.assertFalse(main.keyword_has_explicit_region("春熙路"))
        self.assertFalse(main.keyword_has_explicit_region("市民中心"))

    def test_inputtips_params_include_city_and_location_when_bias_is_available(self):
        params = main.build_inputtips_params(
            amap_key="test-key",
            keyword="春熙路",
            location=main.Point(lng=104.0668, lat=30.5728),
            city="成都市",
            limit=6,
        )

        self.assertEqual(params["key"], "test-key")
        self.assertEqual(params["keywords"], "春熙路")
        self.assertEqual(params["city"], "成都市")
        self.assertEqual(params["location"], "104.0668,30.5728")
        self.assertEqual(params["datatype"], "poi")

    def test_place_suggestions_requires_amap_key(self):
        with mock.patch.dict(main.os.environ, {}, clear=True):
            with self.assertRaises(HTTPException) as ctx:
                main.place_suggestions(main.PlaceSuggestionsQuery(keyword="春熙路"))

        self.assertEqual(ctx.exception.status_code, 500)
        self.assertIn("AMAP_WEB_SERVICE_KEY", ctx.exception.detail)

    def test_amap_failure_raises_clear_error(self):
        with self.assertRaises(HTTPException) as ctx:
            main.ensure_amap_success({"status": "0", "info": "INVALID_USER_KEY", "infocode": "10001"}, "地点建议")

        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("地点建议", ctx.exception.detail)
        self.assertIn("INVALID_USER_KEY", ctx.exception.detail)


if __name__ == "__main__":
    unittest.main()
